//! Nudging: moving the segments of already routed connectors sideways so
//! that routes sharing a stretch are drawn next to each other instead of on
//! top of each other.
//!
//! Shortest routes hug the same obstacle sides and leave pins along the same
//! lines, so they overlap. Following M. Wybrow, K. Marriott, P. J. Stuckey,
//! "Orthogonal Connector Routing", Graph Drawing 2009,
//! <https://doi.org/10.1007/978-3-642-11805-0_22>, the overlaps are resolved
//! one axis at a time: the segments perpendicular to the axis become
//! variables, neighboring segments get a separation constraint, and a
//! one-dimensional placement decides the final coordinates.
//!
//! - [`ordering`] decides which of two coinciding segments goes where.
//! - [`placement`] solves the separation constraints.
//!
//! Every segment may only slide inside its channel, the free space between
//! the obstacles on either side of it, so nudging never moves a route into
//! an obstacle. Segments that end at a pin slide along the side of the shape
//! the pin is on.

pub mod ordering;
pub mod placement;

use std::collections::BTreeMap;

use self::ordering::SegmentRef;
use self::placement::{Groups, Separation, Variable};
use crate::geometry::{EPSILON, Point, Rect};
use crate::spatial::SpatialIndex;

/// The axis segments are moved along in one nudging pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Axis {
    /// Vertical segments are moved horizontally.
    X,
    /// Horizontal segments are moved vertically.
    Y,
}

impl Axis {
    /// The other axis.
    #[must_use]
    pub const fn other(self) -> Self {
        match self {
            Self::X => Self::Y,
            Self::Y => Self::X,
        }
    }

    /// The coordinate of `point` that a pass along this axis changes.
    #[must_use]
    pub const fn position(self, point: Point) -> f64 {
        match self {
            Self::X => point.x,
            Self::Y => point.y,
        }
    }

    /// The coordinate of `point` that runs along the moved segments.
    #[must_use]
    pub const fn along(self, point: Point) -> f64 {
        self.other().position(point)
    }

    fn set_position(self, point: &mut Point, value: f64) {
        match self {
            Self::X => point.x = value,
            Self::Y => point.y = value,
        }
    }

    /// The extent of `rect` across this axis.
    fn span(self, rect: Rect) -> (f64, f64) {
        match self {
            Self::X => (rect.x0, rect.x1),
            Self::Y => (rect.y0, rect.y1),
        }
    }

    /// The whole band of the plane between `low` and `high` along the moved
    /// segments.
    fn band(self, low: f64, high: f64) -> Rect {
        match self {
            Self::X => Rect { x0: f64::NEG_INFINITY, y0: low, x1: f64::INFINITY, y1: high },
            Self::Y => Rect { x0: low, y0: f64::NEG_INFINITY, x1: high, y1: f64::INFINITY },
        }
    }
}

/// A routed connector handed to [`nudge`].
#[derive(Clone, Debug, PartialEq)]
pub struct Path {
    /// The corners of the route, from the source pin to the target pin.
    pub points: Vec<Point>,
    /// The shape the route starts in; its first segment slides along it.
    pub source_side: Rect,
    /// The shape the route ends in; its last segment slides along it.
    pub target_side: Rect,
    /// Sorted positions, in the obstacle index, of the obstacles this route
    /// is allowed to pass through.
    pub transparent: Vec<u32>,
    /// The channels measured for the route's segments the last time it was
    /// nudged. Whatever is still true of them is not measured again.
    pub channels: Channels,
}

/// The free space found around one segment.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Channel {
    position: f64,
    low: f64,
    high: f64,
    min: f64,
    max: f64,
}

/// The channels of the segments of one route, remembered between nudging
/// runs: measuring a channel means looking at every obstacle along the
/// segment, and most segments and obstacles are where they were.
///
/// The owner of the route has to [`forget`](Channels::forget) the channels
/// a changed obstacle may have bounded, and all of them when the obstacles
/// the route may pass through change.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Channels {
    /// Of the segments moved in the pass along each axis, in route order.
    by_axis: [Vec<Channel>; 2],
}

impl Channels {
    /// Forgets every channel.
    pub fn clear(&mut self) {
        self.by_axis.iter_mut().for_each(Vec::clear);
    }

    /// Forgets the channels that an obstacle appearing at, or leaving,
    /// `rect` may change: those of the segments that run past it.
    pub fn forget(&mut self, rect: Rect) {
        for axis in [Axis::X, Axis::Y] {
            let (low, high) = axis.other().span(rect);
            for channel in &mut self.by_axis[axis as usize] {
                if low < channel.high && high > channel.low {
                    channel.position = f64::NAN;
                }
            }
        }
    }
}

/// Settings of the nudging stage.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct NudgeOptions {
    /// Distance kept between routes that share a stretch, space permitting.
    pub gap: f64,
    /// Whether the segments attached to pins take part, sliding along the
    /// side of their shape. Otherwise they stay on the pin.
    pub slide_ends: bool,
    /// Whether a segment between two bends in opposite directions, which can
    /// move without changing the route's length, is centered in its channel.
    pub center: bool,
    /// Whether routes that leave one end point together are drawn next to
    /// each other along the stretch they share. Otherwise they are drawn as
    /// one line up to where they part.
    pub spread_shared_paths: bool,
    /// Whether segments on one line that only meet end to end are moved
    /// apart too, as if they ran side by side.
    pub spread_touching: bool,
}

/// A segment perpendicular to the pass axis.
#[derive(Clone, Copy, Debug)]
struct Segment {
    path: u32,
    index: u32,
    position: f64,
    low: f64,
    high: f64,
    variable: Variable,
}

impl Segment {
    /// Whether the spans of the two segments share more than `slack`; a
    /// negative `slack` accepts spans that are that far apart.
    fn overlaps(&self, other: &Self, slack: f64) -> bool {
        self.low < other.high - slack && other.low < self.high - slack
    }
}

/// The segments of one pass in placement order.
struct Ranking {
    /// Indices of the segments, lowest coordinate first.
    segments: Vec<u32>,
    /// The variable that places the segment of each rank. It never decreases
    /// along the ranks, and the segments of a shared path have the same one,
    /// which is what keeps them on one line.
    variables: Vec<u32>,
}

impl Ranking {
    /// One variable per group of segments placed together: free to move only
    /// where all of them are, and aiming for the middle of where they want
    /// to be.
    fn merged(&self, segments: &[Segment]) -> Vec<Variable> {
        let mut merged: Vec<Variable> = Vec::new();
        let mut wishes: Vec<(f64, f64)> = Vec::new();
        for (&segment, &variable) in self.segments.iter().zip(&self.variables) {
            let own = segments[segment as usize].variable;
            match (merged.get_mut(variable as usize), wishes.get_mut(variable as usize)) {
                (Some(shared), Some(wish)) => {
                    shared.min = shared.min.max(own.min);
                    shared.max = shared.max.min(own.max).max(shared.min);
                    *wish = (wish.0.min(own.desired), wish.1.max(own.desired));
                    shared.desired = f64::midpoint(wish.0, wish.1).clamp(shared.min, shared.max);
                }
                _ => {
                    merged.push(own);
                    wishes.push((own.desired, own.desired));
                }
            }
        }
        merged
    }
}

/// A coordinate usable as an ordered map key.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Along(f64);

impl Eq for Along {}

impl PartialOrd for Along {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Along {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.0.total_cmp(&other.0)
    }
}

/// The segments nearest to the sweep line, as disjoint spans along the
/// segments' direction. Sweeping the segments in placement order, the spans a
/// new segment overlaps are exactly the neighbors it must keep its distance
/// from; everything further back is held off through those.
#[derive(Debug, Default)]
struct Front {
    /// Start of the span to its end and the rank of the segment owning it.
    spans: BTreeMap<Along, (f64, u32)>,
}

impl Front {
    fn overlapping(&self, low: f64, high: f64) -> impl Iterator<Item = (f64, f64, u32)> + '_ {
        let before = self.spans.range(..Along(low)).next_back();
        before
            .into_iter()
            .chain(self.spans.range(Along(low)..Along(high)))
            .map(|(start, &(end, rank))| (start.0, end, rank))
            .filter(move |&(start, end, _)| start < high - EPSILON && end > low + EPSILON)
    }

    /// Lists, without repeats, the ranks of the segments visible from the
    /// span `low..high`.
    fn visible(&self, low: f64, high: f64, ranks: &mut Vec<u32>) {
        ranks.clear();
        ranks.extend(self.overlapping(low, high).map(|(_, _, rank)| rank));
        ranks.sort_unstable();
        ranks.dedup();
    }

    /// Makes `rank` the nearest segment over the span `low..high`.
    fn cover(&mut self, low: f64, high: f64, rank: u32) {
        let hidden: Vec<(f64, f64, u32)> = self.overlapping(low, high).collect();
        for (start, end, owner) in hidden {
            self.spans.remove(&Along(start));
            // What sticks out by no more than the tolerance is not kept:
            // nothing can overlap it, and on the upper side it would take
            // the place of a span that starts exactly at `high`.
            if start < low - EPSILON {
                self.spans.insert(Along(start), (low, owner));
            }
            if end > high + EPSILON {
                self.spans.insert(Along(high), (end, owner));
            }
        }
        self.spans.insert(Along(low), (high, rank));
    }
}

struct Pass<'a> {
    axis: Axis,
    paths: &'a mut [Path],
    obstacles: &'a SpatialIndex,
    options: &'a NudgeOptions,
}

impl Pass<'_> {
    fn run(&mut self) {
        let mut segments = self.segments();
        if segments.is_empty() {
            return;
        }
        let ranking = self.ranked(&segments);
        let separations = self.separations(&segments, &ranking);
        let placed = placement::place(&ranking.merged(&segments), &separations);
        for (&segment, &variable) in ranking.segments.iter().zip(&ranking.variables) {
            segments[segment as usize].position = placed[variable as usize];
        }
        for segment in &segments {
            let points = &mut self.paths[segment.path as usize].points;
            self.axis.set_position(&mut points[segment.index as usize], segment.position);
            self.axis.set_position(&mut points[segment.index as usize + 1], segment.position);
        }
    }

    /// Every segment perpendicular to the axis, path by path.
    ///
    /// A segment that is centered in its channel is listed where the
    /// centering puts it, not where the search left it against an obstacle:
    /// its neighbors are the segments around that place, and those it only
    /// passed on the way there keep theirs.
    fn segments(&mut self) -> Vec<Segment> {
        let mut segments = self.routed_segments();
        if self.options.center {
            self.center(&mut segments);
        }
        segments
    }

    /// The segments where the routes have them.
    fn routed_segments(&mut self) -> Vec<Segment> {
        let mut segments: Vec<Segment> = Vec::new();
        for path_index in 0..self.paths.len() {
            let Ok(path_number) = u32::try_from(path_index) else { break };
            let mut channels = std::mem::take(&mut self.paths[path_index].channels.by_axis[self.axis as usize]);
            let mut measured = 0;
            let path = &self.paths[path_index];
            for (index, pair) in path.points.windows(2).enumerate() {
                let (from, to) = (pair[0], pair[1]);
                let length = (self.axis.along(from) - self.axis.along(to)).abs();
                if (self.axis.position(from) - self.axis.position(to)).abs() > EPSILON || length <= EPSILON {
                    continue;
                }
                let Ok(index) = u32::try_from(index) else { break };
                let position = self.axis.position(from);
                let low = self.axis.along(from).min(self.axis.along(to));
                let mut segment = Segment {
                    path: path_number,
                    index,
                    position,
                    low,
                    high: low + length,
                    variable: Variable { desired: position, min: position, max: position },
                };
                let channel = self.remembered_channel(path, &segment, channels.get(measured));
                segment.variable = self.variable(path, &segment, channel);
                match channels.get_mut(measured) {
                    Some(remembered) => *remembered = channel,
                    None => channels.push(channel),
                }
                measured += 1;
                segments.push(segment);
            }
            channels.truncate(measured);
            self.paths[path_index].channels.by_axis[self.axis as usize] = channels;
        }
        segments
    }

    /// The channel of the segment: `remembered`, when that was measured for
    /// a segment in this very place, or measured now.
    fn remembered_channel(&self, path: &Path, segment: &Segment, remembered: Option<&Channel>) -> Channel {
        let is_same = |channel: &&Channel| {
            channel.position.to_bits() == segment.position.to_bits()
                && channel.low.to_bits() == segment.low.to_bits()
                && channel.high.to_bits() == segment.high.to_bits()
        };
        remembered.filter(is_same).copied().unwrap_or_else(|| {
            let (min, max) = self.channel(path, segment);
            Channel { position: segment.position, low: segment.low, high: segment.high, min, max }
        })
    }

    /// Moves the middle of every Z or S shape to the middle of the room it
    /// has, or onto the line of a segment centered before it that it runs
    /// alongside. Such a segment keeps the route's length wherever it sits
    /// between its two neighbors on the route.
    ///
    /// Each segment has its own room, set by the obstacles along its own
    /// span, so the middles of segments that run down one corridor differ,
    /// and left there the routes would cross each other for no reason.
    /// Gathered on one line they are a bundle like any other: ordered so
    /// that they do not cross and then spread around that line. The
    /// segments with the least room choose first, because the line of one
    /// that has more is unlikely to be within their reach.
    fn center(&self, segments: &mut [Segment]) {
        let mut free: Vec<(f64, usize)> = (0..segments.len())
            .filter_map(|index| self.room(segments, index).map(|(low, high)| (high - low, index)))
            .collect();
        free.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        // The centered segments by the line they were put on.
        let mut lines: BTreeMap<Along, Vec<usize>> = BTreeMap::new();
        for &(_, index) in &free {
            // The room is measured again: a neighbor on the route may have
            // moved since.
            let Some((low, high)) = self.room(segments, index) else { continue };
            let middle = f64::midpoint(low, high);
            let segment = segments[index];
            let runs_alongside = |members: &Vec<usize>| {
                members.iter().any(|&member| {
                    segments[member].path != segment.path && segments[member].overlaps(&segment, EPSILON)
                })
            };
            let line = lines
                .range(Along(low)..=Along(high))
                .filter(|(_, members)| runs_alongside(members))
                .map(|(line, _)| line.0)
                .min_by(|a, b| (a - middle).abs().total_cmp(&(b - middle).abs()))
                .unwrap_or(middle);
            segments[index].position = line;
            segments[index].variable.desired = line;
            lines.entry(Along(line)).or_default().push(index);
        }
    }

    /// The range the segment can be moved over without changing the length
    /// of its route: for the middle of a Z or S shape, between the segments
    /// before and after it on the route, as far as its channel goes.
    fn room(&self, segments: &[Segment], index: usize) -> Option<(f64, f64)> {
        let segment = &segments[index];
        let points = &self.paths[segment.path as usize].points;
        let corner = segment.index as usize;
        if corner == 0 || corner + 2 >= points.len() {
            return None;
        }
        // The segments across the axis two corners away on the route, where
        // they are now, or the pins when the route ends there.
        let moved = |neighbor: Option<&Segment>, corner: usize| {
            neighbor
                .filter(|other| other.path == segment.path && other.index as usize == corner)
                .map(|other| other.position)
        };
        let before = moved(index.checked_sub(1).and_then(|before| segments.get(before)), corner.wrapping_sub(2))
            .unwrap_or_else(|| self.axis.position(points[corner - 1]));
        let after =
            moved(segments.get(index + 1), corner + 2).unwrap_or_else(|| self.axis.position(points[corner + 2]));
        let runs_on = (segment.position - before) * (after - segment.position) > 0.0;
        let low = segment.variable.min.max(before.min(after));
        let high = segment.variable.max.min(before.max(after));
        (runs_on && low <= high).then_some((low, high))
    }

    /// How far the segment may slide; it wants to stay where it is.
    fn variable(&self, path: &Path, segment: &Segment, channel: Channel) -> Variable {
        let position = segment.position;
        let index = segment.index as usize;
        let (is_first, is_last) = (index == 0, index + 2 == path.points.len());
        if (is_first || is_last) && !self.options.slide_ends {
            return Variable { desired: position, min: position, max: position };
        }

        let (mut min, mut max) = (channel.min, channel.max);
        if is_first {
            let (side_low, side_high) = self.axis.span(path.source_side);
            (min, max) = (min.max(side_low), max.min(side_high));
        }
        if is_last {
            let (side_low, side_high) = self.axis.span(path.target_side);
            (min, max) = (min.max(side_low), max.min(side_high));
        }
        // Wherever the segment already is counts as allowed, so the current
        // coordinates always satisfy the bounds.
        (min, max) = (min.min(position), max.max(position));

        Variable { desired: position, min, max }
    }

    /// The free space around the segment: up to the nearest obstacle on
    /// either side that the segment would hit when sliding.
    fn channel(&self, path: &Path, segment: &Segment) -> (f64, f64) {
        let (mut min, mut max) = (f64::NEG_INFINITY, f64::INFINITY);
        let along_axis = self.axis.other();
        self.obstacles.query(self.axis.band(segment.low, segment.high), |obstacle, rect| {
            let (low, high) = along_axis.span(rect);
            if low >= segment.high - EPSILON || high <= segment.low + EPSILON {
                return;
            }
            if path.transparent.binary_search(&obstacle).is_ok() {
                return;
            }
            let (near, far) = self.axis.span(rect);
            if far <= segment.position + EPSILON {
                min = min.max(far);
            } else if near >= segment.position - EPSILON {
                max = max.min(near);
            }
            // Otherwise the segment runs through the obstacle: the shape
            // its own pin is on. It does not bound the channel.
        });
        (min, max)
    }

    /// How much the spans of two segments must share for the segments to be
    /// in each other's way: anything at all, or, when touching segments are
    /// spread too, as little as a common end.
    fn overlap_slack(&self) -> f64 {
        if self.options.spread_touching { -EPSILON } else { EPSILON }
    }

    /// The segments in placement order: by coordinate, with coinciding and
    /// overlapping ones ordered so that their routes do not cross.
    fn ranked(&self, segments: &[Segment]) -> Ranking {
        let mut ranked: Vec<u32> = (0..u32::try_from(segments.len()).unwrap_or(u32::MAX)).collect();
        ranked.sort_unstable_by(|&a, &b| {
            let (a, b) = (&segments[a as usize], &segments[b as usize]);
            a.position
                .total_cmp(&b.position)
                .then(a.low.total_cmp(&b.low))
                .then(a.path.cmp(&b.path))
                .then(a.index.cmp(&b.index))
        });
        // Per rank, whether the segment is placed together with the one before.
        let mut joins = vec![false; ranked.len()];
        let mut start = 0;
        while start < ranked.len() {
            // A run of coinciding segments whose spans chain together.
            let first = &segments[ranked[start] as usize];
            let (position, mut reach) = (first.position, first.high);
            let mut end = start + 1;
            while end < ranked.len() {
                let next = &segments[ranked[end] as usize];
                if next.position - position > EPSILON || next.low >= reach - self.overlap_slack() {
                    break;
                }
                reach = reach.max(next.high);
                end += 1;
            }
            if end - start > 1 {
                self.order_bundle(segments, &mut ranked[start..end], &mut joins[start..end]);
            }
            start = end;
        }
        let mut variable = 0_u32;
        let variables = joins
            .iter()
            .enumerate()
            .map(|(rank, &joins_previous)| {
                if rank > 0 && !joins_previous {
                    variable += 1;
                }
                variable
            })
            .collect();
        Ranking { segments: ranked, variables }
    }

    /// Orders one bundle of coinciding segments by the pairwise rule of
    /// [`ordering::order`]. The pairwise preferences form a graph that is
    /// sorted topologically; a cycle, which means some crossing is
    /// unavoidable, is broken at the segment that comes first by default.
    ///
    /// Segments on a shared path are ordered as one and end up next to each
    /// other; `joins` marks every one of them but the first.
    fn order_bundle(&self, segments: &[Segment], bundle: &mut [u32], joins: &mut [bool]) {
        let count = bundle.len();
        let leaders = self.shared_path_leaders(segments, bundle);
        let mut before: Vec<Vec<u32>> = vec![Vec::new(); count];
        let mut pending = vec![0_u32; count];
        for first in 0..count {
            for second in first + 1..count {
                let (a, b) = (&segments[bundle[first] as usize], &segments[bundle[second] as usize]);
                let (first, second) = (leaders[first], leaders[second]);
                if a.path == b.path || first == second || !a.overlaps(b, self.overlap_slack()) {
                    continue;
                }
                let vote = ordering::order(self.segment_ref(a), self.segment_ref(b), self.axis);
                let (lower, upper) = if vote > 0.0 { (second, first) } else { (first, second) };
                if vote != 0.0 {
                    before[lower as usize].push(upper);
                    pending[upper as usize] += 1;
                }
            }
        }
        let is_leader = |candidate: usize| leaders[candidate] as usize == candidate;
        let mut placed = vec![false; count];
        let mut ordered = Vec::with_capacity(count);
        let mut joined = Vec::with_capacity(count);
        for _ in 0..count {
            let free =
                (0..count).find(|&candidate| is_leader(candidate) && !placed[candidate] && pending[candidate] == 0);
            let unplaced = || (0..count).find(|&candidate| is_leader(candidate) && !placed[candidate]);
            let Some(next) = free.or_else(unplaced) else { break };
            placed[next] = true;
            for member in (next..count).filter(|&member| leaders[member] as usize == next) {
                ordered.push(bundle[member]);
                joined.push(member != next);
            }
            for &upper in &before[next] {
                pending[upper as usize] = pending[upper as usize].saturating_sub(1);
            }
        }
        bundle.copy_from_slice(&ordered);
        joins.copy_from_slice(&joined);
    }

    /// For every segment of the bundle, the first segment of the bundle that
    /// lies on the same shared path, which is the segment itself when shared
    /// paths are spread like any other.
    fn shared_path_leaders(&self, segments: &[Segment], bundle: &[u32]) -> Vec<u32> {
        let count = u32::try_from(bundle.len()).unwrap_or(u32::MAX);
        let mut groups = Groups::new(bundle.len());
        if !self.options.spread_shared_paths {
            for first in 0..count {
                for second in first + 1..count {
                    let (a, b) =
                        (&segments[bundle[first as usize] as usize], &segments[bundle[second as usize] as usize]);
                    let is_shared = a.path != b.path
                        && ordering::is_shared_from_an_end(self.segment_ref(a), self.segment_ref(b), self.axis);
                    if is_shared {
                        groups.union(first, second);
                    }
                }
            }
        }
        (0..count).map(|member| groups.find(member)).collect()
    }

    fn segment_ref(&self, segment: &Segment) -> SegmentRef<'_> {
        SegmentRef { points: &self.paths[segment.path as usize].points, index: segment.index as usize }
    }

    /// The constraints between the variables of the ranked segments: distance
    /// to the nearest neighbors on the lower side, and the order of the
    /// segments of one route, so that no stretch of it turns around.
    fn separations(&self, segments: &[Segment], ranking: &Ranking) -> Vec<Separation> {
        let mut separations = Vec::new();
        let mut variable_of = vec![0_u32; segments.len()];
        let mut front = Front::default();
        let mut visible = Vec::new();
        // Zero, or just enough to see a segment that ends where this one starts.
        let reach = EPSILON - self.overlap_slack();
        for (rank, (&index, &variable)) in ranking.segments.iter().zip(&ranking.variables).enumerate() {
            let Ok(rank) = u32::try_from(rank) else { break };
            variable_of[index as usize] = variable;
            let segment = &segments[index as usize];
            front.visible(segment.low - reach, segment.high + reach, &mut visible);
            for &neighbor_rank in &visible {
                let neighbor = &segments[ranking.segments[neighbor_rank as usize] as usize];
                let neighbor_variable = ranking.variables[neighbor_rank as usize];
                if neighbor.path == segment.path || neighbor_variable == variable {
                    continue;
                }
                // Segments that only meet end to end are in each other's
                // way when they lie on one line, not when they pass at a
                // distance.
                let is_colinear = segment.position - neighbor.position <= EPSILON;
                if !is_colinear && !segment.overlaps(neighbor, EPSILON) {
                    continue;
                }
                // Every neighbor is asked to keep the ideal distance, and
                // every such gap gives way where the room runs out: two
                // bundles in one narrow corridor then share it evenly,
                // instead of the distance between them being kept at the
                // cost of the routes inside each.
                separations.push(Separation {
                    left: neighbor_variable,
                    right: variable,
                    gap: self.options.gap,
                    shrinkable: true,
                });
            }
            front.cover(segment.low, segment.high, rank);
        }
        // `segments` lists each route's segments in route order.
        for later in 1..segments.len() {
            let (first, second) = (&segments[later - 1], &segments[later]);
            if first.path != second.path || (first.position - second.position).abs() <= EPSILON {
                continue;
            }
            let (left, right) = if first.position < second.position { (later - 1, later) } else { (later, later - 1) };
            separations.push(Separation {
                left: variable_of[left],
                right: variable_of[right],
                gap: 0.0,
                shrinkable: false,
            });
        }
        separations
    }
}

/// Removes repeated corners and corners in the middle of a straight stretch.
pub fn simplify(points: &mut Vec<Point>) {
    let mut kept = 0;
    for index in 0..points.len() {
        let point = points[index];
        if kept > 0 && points[kept - 1].manhattan(point) <= EPSILON {
            continue;
        }
        while kept >= 2 && is_straight(points[kept - 2], points[kept - 1], point) {
            kept -= 1;
        }
        points[kept] = point;
        kept += 1;
    }
    // A route of no length still has a start and an end.
    if kept == 1 && points.len() > 1 {
        points[1] = points[0];
        kept = 2;
    }
    points.truncate(kept);
}

/// Whether `middle` lies on the straight stretch from `from` to `to`.
fn is_straight(from: Point, middle: Point, to: Point) -> bool {
    let on_one_line = ((from.x - middle.x).abs() <= EPSILON && (middle.x - to.x).abs() <= EPSILON)
        || ((from.y - middle.y).abs() <= EPSILON && (middle.y - to.y).abs() <= EPSILON);
    let between = (middle.x - from.x) * (to.x - middle.x) >= 0.0 && (middle.y - from.y) * (to.y - middle.y) >= 0.0;
    on_one_line && between
}

/// Nudges the paths apart, first horizontally, then vertically.
pub fn nudge(paths: &mut [Path], obstacles: &SpatialIndex, options: &NudgeOptions) {
    for axis in [Axis::X, Axis::Y] {
        Pass { axis, paths, obstacles, options }.run();
        for path in paths.iter_mut() {
            simplify(&mut path.points);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPTIONS: NudgeOptions =
        NudgeOptions { gap: 5.0, slide_ends: true, center: true, spread_shared_paths: true, spread_touching: false };

    fn path(coordinates: &[(f64, f64)], source_side: Rect, target_side: Rect) -> Path {
        let points = coordinates.iter().map(|&(x, y)| Point::new(x, y)).collect();
        Path { points, source_side, target_side, transparent: Vec::new(), channels: Channels::default() }
    }

    fn coordinates(path: &Path) -> Vec<(f64, f64)> {
        path.points.iter().map(|point| (point.x, point.y)).collect()
    }

    #[test]
    fn nudge_should_spread_duplicate_straight_routes_around_the_pin() {
        let (source, target) =
            (Rect::from_origin_size(0.0, 0.0, 100.0, 60.0), Rect::from_origin_size(400.0, 0.0, 100.0, 60.0));
        let index = SpatialIndex::build(&[source.inflated(10.0), target.inflated(10.0)]);
        let mut paths = vec![path(&[(50.0, 30.0), (450.0, 30.0)], source, target); 3];
        nudge(&mut paths, &index, &OPTIONS);
        let rows: Vec<f64> = paths.iter().map(|path| path.points[0].y).collect();
        assert_eq!(rows, vec![25.0, 30.0, 35.0]);
    }

    #[test]
    fn nudge_should_center_the_middle_of_a_z_shape_between_the_shapes() {
        let (source, target) =
            (Rect::from_origin_size(0.0, 0.0, 100.0, 60.0), Rect::from_origin_size(400.0, 200.0, 100.0, 60.0));
        let index = SpatialIndex::build(&[source.inflated(10.0), target.inflated(10.0)]);
        let mut paths = vec![path(&[(100.0, 30.0), (110.0, 30.0), (110.0, 230.0), (400.0, 230.0)], source, target)];
        nudge(&mut paths, &index, &OPTIONS);
        assert_eq!(coordinates(&paths[0]), vec![(100.0, 30.0), (250.0, 30.0), (250.0, 230.0), (400.0, 230.0)]);
    }

    #[test]
    fn nudge_should_keep_a_detour_against_the_obstacle_it_goes_around() {
        let source = Rect::from_origin_size(0.0, 0.0, 100.0, 60.0);
        let wall = Rect::from_origin_size(200.0, -50.0, 100.0, 160.0);
        let target = Rect::from_origin_size(400.0, 0.0, 100.0, 60.0);
        let index = SpatialIndex::build(&[source.inflated(10.0), wall.inflated(10.0), target.inflated(10.0)]);
        let detour = [(50.0, 30.0), (50.0, 120.0), (450.0, 120.0), (450.0, 30.0)];
        let mut paths = vec![path(&detour, source, target)];
        nudge(&mut paths, &index, &OPTIONS);
        assert_eq!(coordinates(&paths[0]), detour.to_vec());
    }

    #[test]
    fn nudge_should_nest_duplicate_l_shaped_routes_without_crossings() {
        let (source, target) =
            (Rect::from_origin_size(0.0, 0.0, 100.0, 60.0), Rect::from_origin_size(400.0, 200.0, 100.0, 60.0));
        let index = SpatialIndex::build(&[source.inflated(10.0), target.inflated(10.0)]);
        let mut paths = vec![path(&[(50.0, 30.0), (50.0, 230.0), (450.0, 230.0)], source, target); 3];
        nudge(&mut paths, &index, &OPTIONS);
        let mut corners: Vec<(f64, f64)> = paths.iter().map(|path| (path.points[1].x, path.points[1].y)).collect();
        corners.sort_by(|a, b| a.0.total_cmp(&b.0));
        // The further left a route runs down, the lower it runs across.
        assert_eq!(corners, vec![(45.0, 235.0), (50.0, 230.0), (55.0, 225.0)]);
    }

    #[test]
    fn nudge_should_keep_end_segments_on_the_pin_when_ends_do_not_slide() {
        let (source, target) =
            (Rect::from_origin_size(0.0, 0.0, 100.0, 60.0), Rect::from_origin_size(400.0, 0.0, 100.0, 60.0));
        let index = SpatialIndex::build(&[source.inflated(10.0), target.inflated(10.0)]);
        let mut paths = vec![path(&[(50.0, 30.0), (450.0, 30.0)], source, target); 2];
        nudge(&mut paths, &index, &NudgeOptions { slide_ends: false, ..OPTIONS });
        assert!(paths.iter().all(|path| path.points[0].y == 30.0));
    }

    /// Two routes leave one point to the right and part at different
    /// distances from it, one upwards and one downwards.
    fn forked_paths() -> (Vec<Path>, SpatialIndex) {
        let source = Rect::from_origin_size(0.0, 0.0, 100.0, 60.0);
        let (upper, lower) =
            (Rect::from_origin_size(400.0, -200.0, 100.0, 60.0), Rect::from_origin_size(600.0, 200.0, 100.0, 60.0));
        let index = SpatialIndex::build(&[source.inflated(10.0), upper.inflated(10.0), lower.inflated(10.0)]);
        let up = path(&[(100.0, 30.0), (250.0, 30.0), (250.0, -170.0), (400.0, -170.0)], source, upper);
        let down = path(&[(100.0, 30.0), (350.0, 30.0), (350.0, 230.0), (600.0, 230.0)], source, lower);
        (vec![up, down], index)
    }

    #[test]
    fn nudge_should_draw_a_shared_path_as_one_line_when_shared_paths_are_not_spread() {
        let (mut paths, index) = forked_paths();
        nudge(&mut paths, &index, &NudgeOptions { spread_shared_paths: false, ..OPTIONS });
        assert_eq!((paths[0].points[0], paths[1].points[0]), (Point::new(100.0, 30.0), Point::new(100.0, 30.0)));
        assert_eq!((paths[0].points[1].y, paths[1].points[1].y), (30.0, 30.0));
    }

    #[test]
    fn nudge_should_spread_a_shared_path_by_default() {
        let (mut paths, index) = forked_paths();
        nudge(&mut paths, &index, &OPTIONS);
        // The route that turns up runs above the one that turns down.
        assert_eq!((paths[0].points[0].y, paths[1].points[0].y), (27.5, 32.5));
    }

    #[test]
    fn nudge_should_keep_a_third_route_off_a_shared_path() {
        let (mut paths, index) = forked_paths();
        let target = Rect::from_origin_size(800.0, 0.0, 100.0, 60.0);
        // Runs along the shared stretch, but from another point.
        paths.push(path(&[(120.0, 30.0), (800.0, 30.0)], Rect::from_origin_size(110.0, 20.0, 20.0, 20.0), target));
        nudge(&mut paths, &index, &NudgeOptions { spread_shared_paths: false, ..OPTIONS });
        let rows: Vec<f64> = paths.iter().map(|path| path.points[0].y).collect();
        assert_eq!(rows[0], rows[1]);
        assert_eq!((rows[2] - rows[0]).abs(), 5.0);
    }

    #[test]
    fn nudge_should_move_touching_segments_apart_only_when_asked_to() {
        let source = Rect::from_origin_size(0.0, 0.0, 100.0, 60.0);
        let (upper, lower) =
            (Rect::from_origin_size(400.0, -200.0, 100.0, 60.0), Rect::from_origin_size(400.0, 200.0, 100.0, 60.0));
        let index = SpatialIndex::build(&[source.inflated(10.0), upper.inflated(10.0), lower.inflated(10.0)]);
        let fork = || {
            let up = path(&[(100.0, 30.0), (250.0, 30.0), (250.0, -170.0), (400.0, -170.0)], source, upper);
            let down = path(&[(100.0, 30.0), (250.0, 30.0), (250.0, 230.0), (400.0, 230.0)], source, lower);
            vec![up, down]
        };
        let options = NudgeOptions { slide_ends: false, ..OPTIONS };

        let mut together = fork();
        nudge(&mut together, &index, &options);
        assert_eq!(together[0].points[1].x, together[1].points[1].x);

        let mut apart = fork();
        nudge(&mut apart, &index, &NudgeOptions { spread_touching: true, ..options });
        assert_eq!((apart[0].points[1].x - apart[1].points[1].x).abs(), 5.0);
    }

    #[test]
    fn nudge_should_leave_segments_that_meet_end_to_end_on_different_lines_alone() {
        // Two detours, one ending where the other starts but 4 to the side:
        // they do not run alongside, so neither is pushed off its line.
        let (source, target) =
            (Rect::from_origin_size(-200.0, -200.0, 10.0, 10.0), Rect::from_origin_size(900.0, 900.0, 10.0, 10.0));
        let index = SpatialIndex::build(&[]);
        let upper = [(0.0, 0.0), (100.0, 0.0), (100.0, 100.0), (0.0, 100.0)];
        let lower = [(0.0, 300.0), (104.0, 300.0), (104.0, 100.0), (200.0, 100.0)];
        let mut paths = vec![path(&upper, source, target), path(&lower, source, target)];
        let options = NudgeOptions { spread_touching: true, slide_ends: false, center: false, ..OPTIONS };
        nudge(&mut paths, &index, &options);
        assert_eq!((paths[0].points[1].x, paths[1].points[1].x), (100.0, 104.0));
    }

    #[test]
    fn nudge_should_gather_the_middles_of_z_shapes_in_one_corridor_into_a_bundle() {
        // Two Z shapes through the corridor between the shapes, the second
        // one a little higher at both ends. Gathered on one line they run
        // side by side around it, in the order that keeps them apart.
        let (source, target) =
            (Rect::from_origin_size(0.0, 0.0, 100.0, 60.0), Rect::from_origin_size(400.0, 200.0, 100.0, 60.0));
        let index = SpatialIndex::build(&[source.inflated(10.0), target.inflated(10.0)]);
        let inner = [(100.0, 30.0), (110.0, 30.0), (110.0, 230.0), (400.0, 230.0)];
        let upper = [(100.0, 20.0), (110.0, 20.0), (110.0, 220.0), (400.0, 220.0)];
        let mut paths = vec![path(&inner, source, target), path(&upper, source, target)];
        nudge(&mut paths, &index, &NudgeOptions { slide_ends: false, ..OPTIONS });
        let (inner_x, upper_x) = (paths[0].points[1].x, paths[1].points[1].x);
        assert_eq!(f64::midpoint(inner_x, upper_x), 250.0);
        // The upper route turns down past the other one, further right.
        assert_eq!(upper_x - inner_x, 5.0);
    }

    #[test]
    fn front_should_keep_the_span_that_starts_where_a_hidden_one_all_but_ends() {
        let mut front = Front::default();
        // The first span reaches past the start of the second by less than
        // the tolerance, so the second does not hide any of it.
        front.cover(0.0, 100.0 + EPSILON / 2.0, 1);
        front.cover(100.0, 200.0, 2);
        front.cover(-50.0, 100.0, 3);

        let mut ranks = Vec::new();
        front.visible(150.0, 160.0, &mut ranks);
        assert_eq!(ranks, vec![2]);
    }

    #[test]
    fn simplify_should_drop_corners_on_a_straight_stretch() {
        let mut points = vec![
            Point::new(0.0, 0.0),
            Point::new(5.0, 0.0),
            Point::new(5.0, 0.0),
            Point::new(9.0, 0.0),
            Point::new(9.0, 4.0),
        ];
        simplify(&mut points);
        assert_eq!(points, vec![Point::new(0.0, 0.0), Point::new(9.0, 0.0), Point::new(9.0, 4.0)]);
    }
}
