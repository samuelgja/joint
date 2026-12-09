//! The router: the shapes and connectors of a diagram, and their routes.
//!
//! Changes are collected and applied together by
//! [`Router::process_transaction`], which reroutes only the connectors a
//! change can affect, in the spirit of M. Wybrow, K. Marriott,
//! P. J. Stuckey, "Incremental Connector Routing", Graph Drawing 2005,
//! <https://doi.org/10.1007/11618058_40>. A kept route is still a cheapest
//! one unless
//!
//! - one of its own shapes changed,
//! - an obstacle now lies across it, or
//! - an obstacle left a place that a cheaper route could pass through.
//!
//! The last test compares the cost of the kept route with the length of the
//! shortest conceivable route that touches the freed place.

use std::collections::BTreeMap;

#[cfg(feature = "parallel")]
use rayon::prelude::*;

use crate::geometry::{Direction, EPSILON, Point, Rect, interval_gap, ordered};
use crate::grid::{Grid, sort_lines};
use crate::nudge::{Channels, NudgeOptions, Path, nudge, simplify};
use crate::scene::{ConnectorEnd, Obstacles, Pin, ResolvedEnd, Shape};
use crate::search::{Query, SearchScratch, Shortcut, Terminal, find_route};

/// The largest shape or connector id. Ids index dense tables, so callers
/// hand out small numbers and reuse them.
pub const MAX_ID: u32 = (1 << 24) - 1;

/// Fewer searches than this are not worth waking the thread pool for.
#[cfg(feature = "parallel")]
const PARALLEL_THRESHOLD: usize = 8;

/// Why the router refused a call.
#[derive(Clone, Copy, Debug, PartialEq, thiserror::Error)]
pub enum RouterError {
    /// A shape or connector id is too large.
    #[error("id {id} is above the largest supported id {MAX_ID}")]
    IdOutOfRange {
        /// The refused id.
        id: u32,
    },
    /// A coordinate, size or pin position is infinite or not a number.
    #[error("the {what} must be finite")]
    NotFinite {
        /// What was not finite.
        what: &'static str,
    },
    /// An option is negative, infinite or not a number.
    #[error("the option `{name}` must be finite and not negative, got {value}")]
    InvalidOption {
        /// Name of the option.
        name: &'static str,
        /// The refused value.
        value: f64,
    },
}

/// Settings of a [`Router`]. The defaults are those of libavoid.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RouterOptions {
    /// Distance routes keep from shapes.
    pub shape_buffer_distance: f64,
    /// Distance between routes that share a stretch, space permitting.
    pub ideal_nudging_distance: f64,
    /// What a bend costs, in units of route length. A route takes a bend
    /// only to save more length than this.
    pub segment_penalty: f64,
    /// Whether the segments attached to shapes are nudged apart too, which
    /// moves the ends of routes that share a pin off that pin. libavoid's
    /// `nudgeOrthogonalSegmentsConnectedToShapes`.
    pub nudge_connected_segments: bool,
    /// Whether routes that share an end point are nudged apart along the
    /// path they share. Otherwise they leave that end as one line and branch
    /// where they part. libavoid's `nudgeSharedPathsWithCommonEndPoint`.
    pub nudge_shared_paths: bool,
    /// Whether segments on one line that only touch at their ends are nudged
    /// apart. libavoid's `nudgeOrthogonalTouchingColinearSegments`.
    pub nudge_touching_segments: bool,
}

impl Default for RouterOptions {
    fn default() -> Self {
        Self {
            shape_buffer_distance: 0.0,
            ideal_nudging_distance: 4.0,
            segment_penalty: 10.0,
            nudge_connected_segments: true,
            nudge_shared_paths: true,
            nudge_touching_segments: false,
        }
    }
}

impl RouterOptions {
    fn validate(&self) -> Result<(), RouterError> {
        let distances = [
            ("shape_buffer_distance", self.shape_buffer_distance),
            ("ideal_nudging_distance", self.ideal_nudging_distance),
            ("segment_penalty", self.segment_penalty),
        ];
        for (name, value) in distances {
            if !value.is_finite() || value < 0.0 {
                return Err(RouterError::InvalidOption { name, value });
            }
        }
        Ok(())
    }
}

/// The route of a connector.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Route {
    /// The corners of the route, from the source to the target. A route
    /// between two pins at the same place is that single point.
    pub points: Vec<Point>,
    /// Whether the route avoids the obstacles. When no such route exists,
    /// `points` joins the centers of the two shapes and this is `false`.
    pub valid: bool,
}

impl Route {
    fn matches(&self, other: &Self) -> bool {
        self.valid == other.valid
            && self.points.len() == other.points.len()
            && self.points.iter().zip(&other.points).all(|(a, b)| a.manhattan(*b) <= EPSILON)
    }
}

/// A connector and what is known about its route.
#[derive(Clone, Debug)]
struct Connector {
    source: ConnectorEnd,
    target: ConnectorEnd,
    /// Set when the connector is added or set again, until the next
    /// transaction, which then reroutes and reports it.
    is_report_due: bool,
    /// The cheapest route, before nudging. Empty when there is none.
    raw: Vec<Point>,
    /// Cost of `raw`.
    cost: f64,
    /// Ids of the shapes `raw` was allowed to pass through, ascending.
    transparent: Vec<u32>,
    /// Cost of `raw` with the preferences that break ties added.
    preferred: f64,
    /// How far around the pins the search that found `raw` had to look,
    /// which is where the next search for the connector starts.
    margin: f64,
    /// The route as last reported.
    display: Route,
    /// What nudging measured around `raw`, see [`Channels`].
    channels: Channels,
    /// Set while `raw` still stands but a better route may exist that no
    /// transaction has had the time to look for.
    is_check_due: bool,
}

impl Connector {
    fn is_routed(&self) -> bool {
        !self.raw.is_empty()
    }
}

/// A cheapest route found for a connector.
#[derive(Clone, Debug)]
struct Routed {
    points: Vec<Point>,
    cost: f64,
    preferred: f64,
    margin: f64,
}

/// A connector as one transaction sees it.
#[derive(Debug)]
struct Plan {
    connector: u32,
    /// The resolved source and target, when both shapes and pins exist.
    ends: Option<(ResolvedEnd, ResolvedEnd)>,
    /// Positions of the obstacles the route may pass through, ascending.
    transparent: Vec<u32>,
    /// Whether a route is searched for.
    reroute: bool,
    /// What the kept route costs, ties broken, when it still stands and
    /// only a better one is searched for; infinite when the kept route can
    /// no longer be trusted.
    ceiling: f64,
    /// Whether a better route has to pass a place an obstacle left in this
    /// transaction: the kept route was the best one until then.
    is_through_freed: bool,
    /// See [`Connector::margin`].
    margin: f64,
    /// Whether the caller is told about the connector even if its route
    /// comes out the same.
    report: bool,
}

/// What a transaction leaves of the route a connector has.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kept {
    /// It is still a cheapest route.
    Cheapest,
    /// It still stands, and a place an obstacle left may hold a better one.
    Undercut,
    /// It cannot be trusted: it is blocked, or there is none.
    Outdated,
}

/// What the shapes changed in a transaction did to the obstacles.
#[derive(Debug, Default)]
struct Moves {
    /// Buffered rectangles that became obstacles, with their shape id.
    added: Vec<(u32, Rect)>,
    /// Buffered rectangles that stopped being obstacles.
    freed: Vec<Rect>,
}

impl Moves {
    fn collect(changes: &BTreeMap<u32, Option<Rect>>, shapes: &[Option<Shape>], buffer: f64) -> Self {
        let mut moves = Self::default();
        for (&id, &before) in changes {
            let after = shapes.get(id as usize).and_then(Option::as_ref).map(|shape| shape.rect);
            if before == after {
                continue;
            }
            if let Some(rect) = after {
                moves.added.push((id, rect.inflated(buffer)));
            }
            if let Some(rect) = before {
                moves.freed.push(rect.inflated(buffer));
            }
        }
        moves
    }

    /// Whether a new obstacle lies across the route.
    fn blocks(&self, connector: &Connector) -> bool {
        self.added.iter().any(|(shape, rect)| {
            connector.transparent.binary_search(shape).is_err()
                && connector.raw.windows(2).any(|segment| rect.interior_crossed_by(segment[0], segment[1]))
        })
    }

    /// Whether a route through a freed place could cost less than `cost`.
    ///
    /// The shortest route from `s` to `t` that touches a rectangle is the
    /// straight distance plus twice the distance the rectangle is off to the
    /// side on each axis. It has no bend only if `s` and `t` share a line,
    /// and a single bend only if the rectangle lies on one of the two routes
    /// with one bend there are.
    fn shortens(&self, source: &ResolvedEnd, target: &ResolvedEnd, cost: f64, bend_penalty: f64) -> bool {
        self.freed.iter().any(|rect| {
            source.pins.iter().any(|from| {
                target.pins.iter().any(|to| {
                    let (s, t) = (from.point, to.point);
                    let (low_x, high_x) = ordered(s.x, t.x);
                    let (low_y, high_y) = ordered(s.y, t.y);
                    let aside =
                        interval_gap(low_x, high_x, rect.x0, rect.x1) + interval_gap(low_y, high_y, rect.y0, rect.y1);
                    let is_aligned = high_x - low_x <= EPSILON || high_y - low_y <= EPSILON;
                    let is_on_a_corner_route = [Point::new(t.x, s.y), Point::new(s.x, t.y)]
                        .into_iter()
                        .any(|corner| rect.is_touched_by(s, corner) || rect.is_touched_by(corner, t));
                    let bends = if is_aligned {
                        0.0
                    } else if is_on_a_corner_route {
                        1.0
                    } else {
                        2.0
                    };
                    s.manhattan(t) + 2.0 * aside + bends * bend_penalty <= cost + EPSILON
                })
            })
        })
    }
}

/// One search: a connector to reroute whose ends resolved.
#[derive(Clone, Copy, Debug)]
struct Job<'a> {
    connector: u32,
    source: &'a ResolvedEnd,
    target: &'a ResolvedEnd,
    transparent: &'a [u32],
    /// The question to settle when the kept route still stands.
    shortcut: Option<Shortcut<'a>>,
    margin: f64,
}

impl<'a> Job<'a> {
    fn new(plan: &'a Plan, freed: &'a [Rect]) -> Option<Self> {
        let (source, target) = plan.ends.as_ref()?;
        let shortcut = plan
            .ceiling
            .is_finite()
            .then_some(Shortcut { ceiling: plan.ceiling, freed: plan.is_through_freed.then_some(freed) });
        plan.reroute.then_some(Self {
            connector: plan.connector,
            source,
            target,
            transparent: &plan.transparent,
            shortcut,
            margin: plan.margin,
        })
    }

    /// Finds the cheapest route on `grid`, which holds every obstacle but
    /// the transparent ones.
    fn route(
        &self,
        grid: &Grid,
        obstacles: &Obstacles,
        bend_penalty: f64,
        scratch: &mut SearchScratch,
    ) -> Option<Routed> {
        if let Some(point) = self.shared_pin() {
            return Some(Routed { points: vec![point], cost: 0.0, preferred: 0.0, margin: 0.0 });
        }
        let starts = self.terminals(grid, obstacles, self.source, true);
        let goals = self.terminals(grid, obstacles, self.target, false);
        let sources: Vec<Point> = self.source.pins.iter().map(|pin| pin.point).collect();
        let targets: Vec<Point> = self.target.pins.iter().map(|pin| pin.point).collect();
        let hug = self.is_held_by_its_shapes();
        // Held by its shapes, the route enters neither of them.
        let ends = [self.source.buffered, self.target.buffered];
        let query = Query {
            starts: &starts,
            goals: &goals,
            sources: &sources,
            targets: &targets,
            bend_penalty,
            hug,
            avoid: if hug { &ends } else { &[] },
            margin: self.margin,
            shortcut: self.shortcut,
        };
        let found = find_route(grid, &query, scratch)?;

        let mut points = Vec::with_capacity(found.nodes.len() + 2);
        points.push(*sources.get(found.source_pin as usize)?);
        for node in &found.nodes {
            points.push(Point::new(*grid.xs().get(node.column as usize)?, *grid.ys().get(node.row as usize)?));
        }
        points.push(*targets.get(found.target_pin as usize)?);
        simplify(&mut points);
        Some(Routed { points, cost: found.cost, preferred: found.preferred, margin: found.margin })
    }

    /// Whether every place the search may start from or end in lies on the
    /// border of the buffer of its own shape, an obstacle of the grid. Only
    /// then is searching for obstacle-hugging routes alone sound (see
    /// [`Query::hug`]): not for a connector that passes through a shape
    /// around one of its ends, nor from a pin outside its shape's buffer.
    fn is_held_by_its_shapes(&self) -> bool {
        self.transparent.is_empty()
            && [self.source, self.target].into_iter().all(|end| {
                let Rect { x0, y0, x1, y1 } = end.buffered;
                end.pins.iter().map(|pin| pin.point).all(|pin| {
                    (x0 - EPSILON..=x1 + EPSILON).contains(&pin.x) && (y0 - EPSILON..=y1 + EPSILON).contains(&pin.y)
                })
            })
    }

    /// A place where a source pin and a target pin coincide.
    fn shared_pin(&self) -> Option<Point> {
        self.source
            .pins
            .iter()
            .map(|pin| pin.point)
            .find(|point| self.target.pins.iter().any(|pin| pin.point.manhattan(*point) <= EPSILON))
    }

    /// Where the search for a route may start from or end in at `end`: by
    /// pin and direction the pin allows, the point the stub in that
    /// direction ends at.
    ///
    /// A route leaves a pin straight until it is out of the shape's buffer,
    /// and it arrives the same way. That straight stub is not searched; the
    /// search starts where it ends. There is no stub out of a shape the
    /// route may pass through.
    fn stub_ends(&self, end: &'a ResolvedEnd) -> impl Iterator<Item = (usize, Direction, Point)> + use<'a> {
        let is_end_transparent = self.is_transparent(end.obstacle);
        let buffered = end.buffered;
        end.pins.iter().enumerate().flat_map(move |(index, pin)| {
            let point = pin.point;
            pin.allowed().map(move |outward| {
                (index, outward, if is_end_transparent { point } else { stub_end(buffered, point, outward) })
            })
        })
    }

    /// The grid nodes a route may start from or end in. A stub that runs
    /// into another obstacle is not available.
    fn terminals(&self, grid: &Grid, obstacles: &Obstacles, end: &'a ResolvedEnd, is_start: bool) -> Vec<Terminal> {
        let mut terminals = Vec::new();
        for (index, outward, exit) in self.stub_ends(end) {
            let (Some(pin), Ok(pin_index)) = (end.pins.get(index), u32::try_from(index)) else { continue };
            if self.is_stub_blocked(obstacles, end.obstacle, pin.point, exit) {
                continue;
            }
            let Some(node) = grid.node_at(exit.x, exit.y) else { continue };
            let direction = if is_start { outward } else { outward.reversed() };
            terminals.push(Terminal { node, direction, cost: pin.point.manhattan(exit), pin: pin_index });
        }
        terminals
    }

    fn is_transparent(&self, obstacle: u32) -> bool {
        self.transparent.binary_search(&obstacle).is_ok()
    }

    fn is_stub_blocked(&self, obstacles: &Obstacles, own: u32, pin: Point, exit: Point) -> bool {
        let (x0, x1) = ordered(pin.x, exit.x);
        let (y0, y1) = ordered(pin.y, exit.y);
        let mut is_blocked = false;
        obstacles.index.query(Rect { x0, y0, x1, y1 }, |obstacle, rect| {
            is_blocked |= obstacle != own && !self.is_transparent(obstacle) && rect.interior_crossed_by(pin, exit);
        });
        is_blocked
    }
}

/// Where the stub leaving `pin` in the direction `outward` meets the border
/// of its shape's buffer. A pin outside the buffer has no stub.
fn stub_end(buffered: Rect, pin: Point, outward: Direction) -> Point {
    let is_inside = pin.x >= buffered.x0 && pin.x <= buffered.x1 && pin.y >= buffered.y0 && pin.y <= buffered.y1;
    if !is_inside {
        return pin;
    }
    match outward {
        Direction::Up => Point::new(pin.x, buffered.y0),
        Direction::Right => Point::new(buffered.x1, pin.y),
        Direction::Down => Point::new(pin.x, buffered.y1),
        Direction::Left => Point::new(buffered.x0, pin.y),
    }
}

/// The grid lines the searches of a transaction need: the sides of every
/// obstacle and the lines through every pin searched from or to.
fn grid_lines(obstacles: &Obstacles, jobs: &[Job<'_>]) -> (Vec<f64>, Vec<f64>) {
    let rects = obstacles.rects();
    let mut xs = Vec::with_capacity(2 * (rects.len() + jobs.len()));
    let mut ys = Vec::with_capacity(xs.capacity());
    for rect in rects {
        xs.extend([rect.x0, rect.x1]);
        ys.extend([rect.y0, rect.y1]);
    }
    for job in jobs {
        for pin in job.source.pins.iter().chain(&job.target.pins) {
            xs.push(pin.point.x);
            ys.push(pin.point.y);
        }
    }
    sort_lines(&mut xs);
    sort_lines(&mut ys);
    (xs, ys)
}

/// Routes the jobs of one grid, on the thread pool when there are enough.
#[cfg(feature = "parallel")]
fn route_group(
    grid: &Grid,
    obstacles: &Obstacles,
    jobs: &[Job<'_>],
    bend_penalty: f64,
    scratch: &mut SearchScratch,
) -> Vec<Option<Routed>> {
    if jobs.len() < PARALLEL_THRESHOLD {
        return jobs.iter().map(|job| job.route(grid, obstacles, bend_penalty, scratch)).collect();
    }
    jobs.par_iter()
        .map_init(SearchScratch::new, |scratch, job| job.route(grid, obstacles, bend_penalty, scratch))
        .collect()
}

/// Routes the jobs of one grid.
#[cfg(not(feature = "parallel"))]
fn route_group(
    grid: &Grid,
    obstacles: &Obstacles,
    jobs: &[Job<'_>],
    bend_penalty: f64,
    scratch: &mut SearchScratch,
) -> Vec<Option<Routed>> {
    jobs.iter().map(|job| job.route(grid, obstacles, bend_penalty, scratch)).collect()
}

/// Finds a route for every plan that asks for one. Connectors that may pass
/// through the same obstacles share a grid.
fn route_plans(
    plans: &[Plan],
    obstacles: &Obstacles,
    freed: &[Rect],
    bend_penalty: f64,
    scratch: &mut SearchScratch,
) -> Vec<(u32, Routed)> {
    let mut jobs: Vec<Job<'_>> = plans.iter().filter_map(|plan| Job::new(plan, freed)).collect();
    if jobs.is_empty() {
        return Vec::new();
    }
    jobs.sort_by(|a, b| a.transparent.cmp(b.transparent));
    let (xs, ys) = grid_lines(obstacles, &jobs);

    let mut routed = Vec::with_capacity(jobs.len());
    for group in jobs.chunk_by(|a, b| a.transparent == b.transparent) {
        let transparent = group.first().map_or(&[][..], |job| job.transparent);
        let solid: Vec<Rect> = (0..)
            .zip(obstacles.rects())
            .filter(|(position, _)| transparent.binary_search(position).is_err())
            .map(|(_, rect)| *rect)
            .collect();
        let ends = group.iter().flat_map(|job| job.stub_ends(job.source).chain(job.stub_ends(job.target)));
        let grid = Grid::build(&xs, &ys, &solid, ends.map(|(_, _, point)| point));
        let found = route_group(&grid, obstacles, group, bend_penalty, scratch);
        routed.extend(group.iter().zip(found).filter_map(|(job, found)| Some((job.connector, found?))));
    }
    routed
}

/// How many routes that still stand a transaction checks for a better one
/// when shapes changed in it: few, so that a move costs the same however
/// many routes it could shorten.
const CHECKS_PER_CHANGE: usize = 4;
/// The same for a transaction in which nothing changed, which is there to
/// work the waiting checks off.
const CHECKS_WHEN_IDLE: usize = 16;

/// Routes connectors between shapes, around the other shapes.
///
/// Shapes and connectors are named by ids the caller chooses. Nothing is
/// routed until [`Router::process_transaction`] runs.
#[derive(Debug, Default)]
pub struct Router {
    options: RouterOptions,
    shapes: Vec<Option<Shape>>,
    connectors: Vec<Option<Connector>>,
    /// The rectangle, before the open transaction, of every shape changed
    /// in it; `None` for a shape that did not exist.
    changes: BTreeMap<u32, Option<Rect>>,
    /// Set when the options changed, which outdates every route.
    is_everything_outdated: bool,
    changed: Vec<u32>,
    scratch: SearchScratch,
    /// The connector the next transaction starts with when it picks the
    /// routes to check, so that every route gets its turn.
    next_check: u32,
    /// How many connectors have a check due.
    checks_due: usize,
}

impl Router {
    /// Creates an empty router.
    ///
    /// # Errors
    ///
    /// [`RouterError::InvalidOption`] when a distance or penalty is negative
    /// or not finite.
    pub fn new(options: RouterOptions) -> Result<Self, RouterError> {
        options.validate()?;
        Ok(Self { options, ..Self::default() })
    }

    /// The current settings.
    #[must_use]
    pub const fn options(&self) -> RouterOptions {
        self.options
    }

    /// Replaces the settings. Every connector is rerouted by the next
    /// transaction.
    ///
    /// # Errors
    ///
    /// [`RouterError::InvalidOption`] when a distance or penalty is negative
    /// or not finite. The settings are then left as they were.
    pub fn set_options(&mut self, options: RouterOptions) -> Result<(), RouterError> {
        options.validate()?;
        if options != self.options {
            self.options = options;
            self.is_everything_outdated = true;
        }
        Ok(())
    }

    /// Adds the shape `id`, or moves, resizes or re-pins it. The next
    /// transaction reports every connector attached to it.
    ///
    /// # Errors
    ///
    /// [`RouterError::IdOutOfRange`] for an id above [`MAX_ID`] and
    /// [`RouterError::NotFinite`] for a rectangle or pin that is not finite.
    /// The shape is then left as it was.
    pub fn set_shape(&mut self, id: u32, rect: Rect, pins: &[Pin]) -> Result<(), RouterError> {
        let slot = checked_slot(id)?;
        let rect = checked_rect(rect)?;
        if !pins.iter().all(|pin| pin.x.is_finite() && pin.y.is_finite()) {
            return Err(RouterError::NotFinite { what: "pin position" });
        }
        if self.shapes.len() <= slot {
            self.shapes.resize(slot + 1, None);
        }
        self.replace_shape(id, Shape { rect, pins: pins.to_vec() });
        Ok(())
    }

    /// Moves or resizes the shape `id`, which keeps its pins. Returns
    /// whether the shape exists.
    ///
    /// # Errors
    ///
    /// [`RouterError::NotFinite`] for a rectangle that is not finite. The
    /// shape is then left as it was.
    pub fn move_shape(&mut self, id: u32, rect: Rect) -> Result<bool, RouterError> {
        let rect = checked_rect(rect)?;
        let Some(Some(shape)) = self.shapes.get(id as usize) else { return Ok(false) };
        let pins = shape.pins.clone();
        self.replace_shape(id, Shape { rect, pins });
        Ok(true)
    }

    /// Stores `shape` in its slot, which exists, and notes the change. A
    /// shape set to what it already is counts as changed too: the caller
    /// asked for its connectors, and gets them reported.
    fn replace_shape(&mut self, id: u32, shape: Shape) {
        let Some(stored) = self.shapes.get_mut(id as usize) else { return };
        self.changes.entry(id).or_insert(stored.as_ref().map(|previous| previous.rect));
        *stored = Some(shape);
    }

    /// Removes the shape `id`. Connectors attached to it stay, without a
    /// valid route, until the shape is set again. Returns whether the shape
    /// existed.
    pub fn delete_shape(&mut self, id: u32) -> bool {
        let Some(previous) = self.shapes.get_mut(id as usize).and_then(Option::take) else { return false };
        self.changes.entry(id).or_insert(Some(previous.rect));
        true
    }

    /// Whether the shape `id` exists.
    #[must_use]
    pub fn has_shape(&self, id: u32) -> bool {
        self.shapes.get(id as usize).is_some_and(Option::is_some)
    }

    /// Adds the connector `id`, or attaches it to other ends. The next
    /// transaction reports it, even when it is set to the ends it has.
    ///
    /// # Errors
    ///
    /// [`RouterError::IdOutOfRange`] when the connector id or one of the
    /// shape ids is above [`MAX_ID`]. The connector is then left as it was.
    pub fn set_connector(&mut self, id: u32, source: ConnectorEnd, target: ConnectorEnd) -> Result<(), RouterError> {
        let slot = checked_slot(id)?;
        checked_slot(source.shape)?;
        checked_slot(target.shape)?;
        if self.connectors.len() <= slot {
            self.connectors.resize(slot + 1, None);
        }
        let Some(stored) = self.connectors.get_mut(slot) else { return Ok(()) };
        if let Some(connector) =
            stored.as_mut().filter(|connector| connector.source == source && connector.target == target)
        {
            connector.is_report_due = true;
            return Ok(());
        }
        *stored = Some(Connector {
            source,
            target,
            is_report_due: true,
            raw: Vec::new(),
            cost: 0.0,
            transparent: Vec::new(),
            preferred: 0.0,
            margin: 0.0,
            display: Route::default(),
            channels: Channels::default(),
            is_check_due: false,
        });
        Ok(())
    }

    /// Removes the connector `id`. Returns whether it existed.
    pub fn delete_connector(&mut self, id: u32) -> bool {
        self.connectors.get_mut(id as usize).and_then(Option::take).is_some()
    }

    /// Whether the connector `id` exists.
    #[must_use]
    pub fn has_connector(&self, id: u32) -> bool {
        self.connectors.get(id as usize).is_some_and(Option::is_some)
    }

    /// Removes every shape and connector.
    pub fn clear(&mut self) {
        self.shapes.clear();
        self.connectors.clear();
        self.changes.clear();
        self.changed.clear();
        self.checks_due = 0;
    }

    /// The route of the connector `id` as of the last transaction.
    #[must_use]
    pub fn route(&self, id: u32) -> Option<&Route> {
        self.connectors.get(id as usize)?.as_ref().map(|connector| &connector.display)
    }

    /// The ids, ascending, of the connectors the last transaction reported.
    #[must_use]
    pub fn reported(&self) -> &[u32] {
        &self.changed
    }

    /// Applies the changes made since the last transaction and returns the
    /// ids, ascending, of the connectors to redraw: those that are new,
    /// those attached to a changed shape, and those whose route came out
    /// different.
    pub fn process_transaction(&mut self) -> &[u32] {
        let obstacles = Obstacles::snapshot(&self.shapes, self.options.shape_buffer_distance);
        let moves = Moves::collect(&self.changes, &self.shapes, self.options.shape_buffer_distance);
        let mut plans = self.plan(&obstacles, &moves);
        self.schedule_checks(&mut plans);
        self.forget_channels(&moves);

        let routed = route_plans(&plans, &obstacles, &moves.freed, self.options.segment_penalty, &mut self.scratch);
        self.keep_routes(&plans, &obstacles, routed);
        let displays = self.nudged(&plans, &obstacles);
        self.publish(&plans, displays);

        self.changes.clear();
        self.is_everything_outdated = false;
        &self.changed
    }

    /// Whether a route that still stands is waiting to be checked for a
    /// better one. Transactions with nothing else to do work the checks off,
    /// so calling [`Router::process_transaction`] until this is `false`
    /// leaves every route a cheapest one.
    #[must_use]
    pub const fn has_checks_due(&self) -> bool {
        self.checks_due > 0
    }

    /// Limits how many routes that still stand are checked for a better one
    /// in this transaction, and leaves the rest for the next ones.
    ///
    /// A place an obstacle left can shorten routes all over the diagram, so
    /// how many there are to check grows with the diagram, while nearly all
    /// of them come out unchanged. A route that waits is still a valid one,
    /// only possibly not the cheapest; new and blocked routes never wait.
    fn schedule_checks(&mut self, plans: &mut [Plan]) {
        let is_idle = self.changes.is_empty() && !self.is_everything_outdated;
        let mut budget = if is_idle { CHECKS_WHEN_IDLE } else { CHECKS_PER_CHANGE };
        let first = plans.partition_point(|plan| plan.connector < self.next_check);
        let (before, after) = plans.split_at_mut(first);
        self.checks_due = 0;
        for plan in after.iter_mut().chain(before) {
            let Some(connector) = self.connectors.get_mut(plan.connector as usize).and_then(Option::as_mut) else {
                continue;
            };
            let is_asked_now = plan.reroute && plan.ceiling.is_finite();
            if plan.reroute && !is_asked_now {
                // Searched from scratch, which settles it.
                connector.is_check_due = false;
                continue;
            }
            if !is_asked_now && !connector.is_check_due {
                continue;
            }
            if budget == 0 {
                connector.is_check_due = true;
                self.checks_due += 1;
                plan.reroute = false;
                plan.ceiling = f64::INFINITY;
                continue;
            }
            budget -= 1;
            // A check that waited covers places that obstacles left since.
            plan.is_through_freed = is_asked_now && !connector.is_check_due;
            plan.reroute = true;
            plan.ceiling = connector.preferred;
            connector.is_check_due = false;
            self.next_check = plan.connector + 1;
        }
    }

    /// Forgets what nudging measured against obstacles that are no longer
    /// where they were.
    fn forget_channels(&mut self, moves: &Moves) {
        let is_everything_outdated = self.is_everything_outdated;
        for connector in self.connectors.iter_mut().flatten() {
            if is_everything_outdated {
                connector.channels.clear();
                continue;
            }
            let changed = moves.added.iter().map(|(_, rect)| rect).chain(&moves.freed);
            changed.for_each(|rect| connector.channels.forget(*rect));
        }
    }

    /// Resolves every connector against the obstacles and decides which
    /// ones to reroute.
    fn plan(&self, obstacles: &Obstacles, moves: &Moves) -> Vec<Plan> {
        let mut plans = Vec::with_capacity(self.connectors.len());
        for (slot, connector) in self.connectors.iter().enumerate() {
            let (Some(connector), Ok(id)) = (connector, u32::try_from(slot)) else { continue };
            let ends = obstacles
                .resolve(&self.shapes, connector.source)
                .zip(obstacles.resolve(&self.shapes, connector.target));
            let mut transparent = Vec::new();
            if let Some((source, target)) = &ends {
                obstacles.containing(source, &mut transparent);
                obstacles.containing(target, &mut transparent);
                transparent.sort_unstable();
                transparent.dedup();
            }
            let is_end_changed = self.changes.contains_key(&connector.source.shape)
                || self.changes.contains_key(&connector.target.shape);
            let report = connector.is_report_due || self.is_everything_outdated || is_end_changed;
            let kept = if report {
                Kept::Outdated
            } else {
                self.kept(connector, ends.as_ref(), &transparent, obstacles, moves)
            };
            plans.push(Plan {
                connector: id,
                ends,
                transparent,
                reroute: kept != Kept::Cheapest,
                ceiling: if kept == Kept::Undercut { connector.preferred } else { f64::INFINITY },
                is_through_freed: kept == Kept::Undercut,
                margin: connector.margin,
                report,
            });
        }
        plans
    }

    /// What became of the kept route of a connector none of whose own
    /// shapes changed.
    fn kept(
        &self,
        connector: &Connector,
        ends: Option<&(ResolvedEnd, ResolvedEnd)>,
        transparent: &[u32],
        obstacles: &Obstacles,
        moves: &Moves,
    ) -> Kept {
        let is_transparency_kept = transparent.len() == connector.transparent.len()
            && transparent
                .iter()
                .zip(&connector.transparent)
                .all(|(position, shape)| obstacles.shape_ids.get(*position as usize) == Some(shape));
        if !is_transparency_kept {
            return Kept::Outdated;
        }
        // Only space that opened up can give a route to a connector that
        // had none.
        if !connector.is_routed() {
            return if moves.freed.is_empty() { Kept::Cheapest } else { Kept::Outdated };
        }
        let Some((source, target)) = ends else { return Kept::Outdated };
        if moves.blocks(connector) {
            Kept::Outdated
        } else if moves.shortens(source, target, connector.cost, self.options.segment_penalty) {
            Kept::Undercut
        } else {
            Kept::Cheapest
        }
    }

    /// Stores the outcome of the searches.
    fn keep_routes(&mut self, plans: &[Plan], obstacles: &Obstacles, routed: Vec<(u32, Routed)>) {
        // A route that only a cheaper one would replace stays until one is found.
        for plan in plans.iter().filter(|plan| plan.reroute && plan.ceiling.is_infinite()) {
            let Some(connector) = self.connector_mut(plan.connector) else { continue };
            connector.raw.clear();
            connector.cost = 0.0;
            connector.channels.clear();
            connector.transparent.clear();
            connector
                .transparent
                .extend(plan.transparent.iter().filter_map(|position| obstacles.shape_ids.get(*position as usize)));
        }
        for (id, route) in routed {
            let Some(connector) = self.connector_mut(id) else { continue };
            connector.raw = route.points;
            connector.channels.clear();
            connector.cost = route.cost;
            connector.preferred = route.preferred;
            connector.margin = route.margin;
        }
    }

    /// The routes to draw: the cheapest routes nudged apart, in the order of
    /// `plans`. Connectors without a route get the line between the centers
    /// of their shapes.
    fn nudged(&mut self, plans: &[Plan], obstacles: &Obstacles) -> Vec<Route> {
        let mut displays = Vec::with_capacity(plans.len());
        let mut paths = Vec::new();
        // Per path, where its display goes and whose connector it is.
        let mut owners = Vec::new();
        for plan in plans {
            let Some(connector) = self.connector_mut(plan.connector) else {
                displays.push(Route::default());
                continue;
            };
            let raw = &connector.raw;
            let centers = plan.ends.iter().flat_map(|(source, target)| [center(source.shape), center(target.shape)]);
            match (&plan.ends, raw.len()) {
                (Some((source, target)), 2..) => {
                    owners.push((displays.len(), plan.connector));
                    paths.push(Path {
                        points: raw.clone(),
                        source_side: source.shape,
                        target_side: target.shape,
                        transparent: plan.transparent.clone(),
                        channels: std::mem::take(&mut connector.channels),
                    });
                    displays.push(Route { points: Vec::new(), valid: true });
                }
                (Some(_), 1) => displays.push(Route { points: raw.clone(), valid: true }),
                _ => displays.push(Route { points: centers.collect(), valid: false }),
            }
        }

        let options = NudgeOptions {
            gap: self.options.ideal_nudging_distance,
            slide_ends: self.options.nudge_connected_segments,
            center: true,
            spread_shared_paths: self.options.nudge_shared_paths,
            spread_touching: self.options.nudge_touching_segments,
        };
        nudge(&mut paths, &obstacles.index, &options);
        for ((display, connector), path) in owners.into_iter().zip(paths) {
            if let Some(display) = displays.get_mut(display) {
                display.points = path.points;
            }
            if let Some(connector) = self.connector_mut(connector) {
                connector.channels = path.channels;
            }
        }
        displays
    }

    /// Stores the routes to draw and lists the connectors to redraw.
    fn publish(&mut self, plans: &[Plan], displays: Vec<Route>) {
        self.changed.clear();
        for (plan, display) in plans.iter().zip(displays) {
            let Some(connector) = self.connectors.get_mut(plan.connector as usize).and_then(Option::as_mut) else {
                continue;
            };
            if plan.report || !connector.display.matches(&display) {
                self.changed.push(plan.connector);
            }
            connector.display = display;
            connector.is_report_due = false;
        }
    }

    fn connector_mut(&mut self, id: u32) -> Option<&mut Connector> {
        self.connectors.get_mut(id as usize)?.as_mut()
    }
}

/// The table slot of `id`.
fn checked_slot(id: u32) -> Result<usize, RouterError> {
    if id > MAX_ID {
        return Err(RouterError::IdOutOfRange { id });
    }
    Ok(id as usize)
}

/// `rect` with its corners in order.
fn checked_rect(rect: Rect) -> Result<Rect, RouterError> {
    if ![rect.x0, rect.y0, rect.x1, rect.y1].into_iter().all(f64::is_finite) {
        return Err(RouterError::NotFinite { what: "shape rectangle" });
    }
    let (x0, x1) = ordered(rect.x0, rect.x1);
    let (y0, y1) = ordered(rect.y0, rect.y1);
    Ok(Rect { x0, y0, x1, y1 })
}

fn center(rect: Rect) -> Point {
    Point::new(f64::midpoint(rect.x0, rect.x1), f64::midpoint(rect.y0, rect.y1))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: u8 = 15;
    const CENTER: u32 = 1;

    fn router() -> Router {
        Router {
            options: RouterOptions {
                shape_buffer_distance: 10.0,
                ideal_nudging_distance: 5.0,
                ..RouterOptions::default()
            },
            ..Router::default()
        }
    }

    fn add_shape(router: &mut Router, id: u32, x: f64, y: f64, width: f64, height: f64) {
        let pins = [Pin { class_id: CENTER, x: 0.5, y: 0.5, directions: ALL }];
        assert_eq!(router.set_shape(id, Rect::from_origin_size(x, y, width, height), &pins), Ok(()));
    }

    fn connect(router: &mut Router, id: u32, source: u32, target: u32) {
        let end = |shape| ConnectorEnd { shape, pin_class: CENTER };
        assert_eq!(router.set_connector(id, end(source), end(target)), Ok(()));
    }

    fn points(router: &Router, id: u32) -> Vec<(f64, f64)> {
        router.route(id).map(|route| route.points.iter().map(|point| (point.x, point.y)).collect()).unwrap_or_default()
    }

    /// Two shapes side by side with a connector, and a third shape far away
    /// with a connector to the second.
    fn scene() -> Router {
        let mut router = router();
        add_shape(&mut router, 0, 0.0, 0.0, 100.0, 60.0);
        add_shape(&mut router, 1, 400.0, 0.0, 100.0, 60.0);
        add_shape(&mut router, 2, 0.0, 600.0, 100.0, 60.0);
        add_shape(&mut router, 3, 400.0, 600.0, 100.0, 60.0);
        connect(&mut router, 0, 0, 1);
        connect(&mut router, 1, 2, 3);
        router.process_transaction();
        router
    }

    #[test]
    fn first_transaction_reports_every_connector() {
        let mut router = router();
        add_shape(&mut router, 0, 0.0, 0.0, 100.0, 60.0);
        add_shape(&mut router, 1, 400.0, 0.0, 100.0, 60.0);
        connect(&mut router, 0, 0, 1);
        connect(&mut router, 1, 1, 0);

        assert_eq!(router.process_transaction(), &[0, 1]);
    }

    #[test]
    fn transaction_without_changes_reports_nothing() {
        let mut router = scene();

        assert_eq!(router.process_transaction(), &[] as &[u32]);
    }

    #[test]
    fn setting_a_shape_to_what_it_is_reports_its_connectors_with_the_same_route() {
        let mut router = scene();
        let before = points(&router, 0);
        add_shape(&mut router, 0, 0.0, 0.0, 100.0, 60.0);

        assert_eq!(router.process_transaction(), &[0]);
        assert_eq!(points(&router, 0), before);
    }

    #[test]
    fn setting_a_connector_to_the_ends_it_has_reports_it_with_the_same_route() {
        let mut router = scene();
        let before = points(&router, 1);
        connect(&mut router, 1, 2, 3);

        assert_eq!(router.process_transaction(), &[1]);
        assert_eq!(points(&router, 1), before);
    }

    #[test]
    fn moving_a_shape_reports_its_connectors_only() {
        let mut router = scene();
        add_shape(&mut router, 0, 0.0, 20.0, 100.0, 60.0);

        assert_eq!(router.process_transaction(), &[0]);
    }

    #[test]
    fn obstacle_dropped_on_a_route_reroutes_it() {
        let mut router = scene();
        add_shape(&mut router, 4, 200.0, -50.0, 100.0, 160.0);

        assert_eq!(router.process_transaction(), &[0]);
        assert_eq!(points(&router, 0), [(50.0, 30.0), (50.0, 120.0), (450.0, 120.0), (450.0, 30.0)]);
    }

    #[test]
    fn obstacle_dropped_away_from_every_route_reports_nothing() {
        let mut router = scene();
        add_shape(&mut router, 4, 200.0, 250.0, 100.0, 100.0);

        assert_eq!(router.process_transaction(), &[] as &[u32]);
    }

    #[test]
    fn removing_the_obstacle_straightens_the_route_again() {
        let mut router = scene();
        add_shape(&mut router, 4, 200.0, -50.0, 100.0, 160.0);
        router.process_transaction();
        assert!(router.delete_shape(4));

        assert_eq!(router.process_transaction(), &[0]);
        assert_eq!(points(&router, 0), [(50.0, 30.0), (450.0, 30.0)]);
    }

    #[test]
    fn incremental_routes_equal_a_full_reroute() {
        let mut incremental = scene();
        add_shape(&mut incremental, 4, 200.0, -50.0, 100.0, 160.0);
        incremental.process_transaction();
        add_shape(&mut incremental, 4, 200.0, 500.0, 100.0, 260.0);
        incremental.process_transaction();

        let mut full = scene();
        add_shape(&mut full, 4, 200.0, 500.0, 100.0, 260.0);
        full.process_transaction();

        assert_eq!((points(&incremental, 0), points(&incremental, 1)), (points(&full, 0), points(&full, 1)));
    }

    const LEFT_SIDE: u32 = 2;
    const RIGHT_SIDE: u32 = 3;
    const PORT_SCENE_SIDE: u32 = 6;
    const PORT_SCENE_DRAGS: u32 = 16;

    /// A reproducible stream of integers below a bound.
    struct Random(u32);

    impl Random {
        fn below(&mut self, bound: u32) -> u32 {
            self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (self.0 >> 8) % bound
        }
    }

    /// A shape with an input pin on its left side and an output pin on its
    /// right side, each leaving the shape one way only.
    fn add_port_shape(router: &mut Router, id: u32, x: f64, y: f64) {
        let pins = [
            Pin { class_id: LEFT_SIDE, x: 0.0, y: 0.5, directions: Direction::Left.flag() },
            Pin { class_id: RIGHT_SIDE, x: 1.0, y: 0.5, directions: Direction::Right.flag() },
        ];
        assert_eq!(router.set_shape(id, Rect::from_origin_size(x, y, 100.0, 60.0), &pins), Ok(()));
    }

    /// Where the shapes of the port scene are, on a jittered raster.
    fn port_scene_origins() -> Vec<(f64, f64)> {
        let mut random = Random(5);
        (0..PORT_SCENE_SIDE * PORT_SCENE_SIDE)
            .map(|index| {
                let x = f64::from(index % PORT_SCENE_SIDE) * 220.0 + f64::from(random.below(60));
                let y = f64::from(index / PORT_SCENE_SIDE) * 160.0 + f64::from(random.below(40));
                (x, y)
            })
            .collect()
    }

    /// The port scene with its shapes at `origins`, routed in one transaction.
    fn port_scene(origins: &[(f64, f64)]) -> Router {
        let mut router = router();
        for (id, &(x, y)) in (0..).zip(origins) {
            add_port_shape(&mut router, id, x, y);
        }
        let mut random = Random(11);
        let shape_count = PORT_SCENE_SIDE * PORT_SCENE_SIDE;
        for id in 0..2 * shape_count {
            let (source, target) = (random.below(shape_count), random.below(shape_count));
            let ends = (
                ConnectorEnd { shape: source, pin_class: RIGHT_SIDE },
                ConnectorEnd { shape: target, pin_class: LEFT_SIDE },
            );
            assert_eq!(router.set_connector(id, ends.0, ends.1), Ok(()));
        }
        router.process_transaction();
        router
    }

    /// Works off the checks the transactions so far left for later.
    fn settle(router: &mut Router) {
        while router.has_checks_due() {
            router.process_transaction();
        }
    }

    const WALLED_ROWS: u32 = 10;
    const WALL: u32 = 100;

    /// Connectors side by side that all go around one wall.
    fn walled_rows() -> Router {
        let mut router = router();
        for row in 0..WALLED_ROWS {
            let y = f64::from(row) * 200.0;
            add_shape(&mut router, 2 * row, 0.0, y, 100.0, 60.0);
            add_shape(&mut router, 2 * row + 1, 600.0, y, 100.0, 60.0);
            connect(&mut router, row, 2 * row, 2 * row + 1);
        }
        add_shape(&mut router, WALL, 300.0, -100.0, 100.0, f64::from(WALLED_ROWS) * 200.0 + 100.0);
        router.process_transaction();
        router
    }

    fn straight_rows(router: &Router) -> usize {
        (0..WALLED_ROWS).filter(|&row| points(router, row).len() == 2).count()
    }

    #[test]
    fn freed_place_that_shortens_many_routes_is_worked_off_a_few_routes_at_a_time() {
        let mut router = walled_rows();
        assert_eq!(straight_rows(&router), 0);
        assert!(router.delete_shape(WALL));

        router.process_transaction();
        assert_eq!(straight_rows(&router), CHECKS_PER_CHANGE);
        assert!(router.has_checks_due());

        settle(&mut router);
        assert_eq!(straight_rows(&router), WALLED_ROWS as usize);
    }

    #[test]
    fn route_waiting_for_its_check_is_rerouted_at_once_when_it_is_blocked() {
        let mut router = walled_rows();
        assert!(router.delete_shape(WALL));
        router.process_transaction();
        let waiting = (0..WALLED_ROWS).rev().find(|&row| points(&router, row).len() > 2).unwrap_or_default();
        // Dropped on the first stretch of the route that still goes around.
        add_shape(&mut router, WALL + 1, 180.0, f64::from(waiting) * 200.0 - 40.0, 40.0, 140.0);

        router.process_transaction();
        let route = points(&router, waiting);
        let blocker = Rect::from_origin_size(180.0, f64::from(waiting) * 200.0 - 40.0, 40.0, 140.0);
        let is_clear = route.windows(2).all(|pair| {
            !blocker.interior_crossed_by(Point::new(pair[0].0, pair[0].1), Point::new(pair[1].0, pair[1].1))
        });
        assert!(is_clear);
    }

    fn costs(router: &Router) -> Vec<f64> {
        router.connectors.iter().flatten().map(|connector| connector.cost).collect()
    }

    #[test]
    fn dragged_port_scene_keeps_every_route_as_cheap_as_a_full_reroute() {
        let mut origins = port_scene_origins();
        let mut dragged = port_scene(&origins);
        let mut random = Random(23);
        for _ in 0..PORT_SCENE_DRAGS {
            let id = random.below(PORT_SCENE_SIDE * PORT_SCENE_SIDE);
            let origin = &mut origins[id as usize];
            origin.0 += f64::from(random.below(90)) - 45.0;
            origin.1 += f64::from(random.below(90)) - 45.0;
            add_port_shape(&mut dragged, id, origin.0, origin.1);
            dragged.process_transaction();
            settle(&mut dragged);

            // Routes of one cost may differ: which of them a search returns
            // depends on the window it ran in.
            let dearer: Vec<(f64, f64)> = costs(&dragged)
                .into_iter()
                .zip(costs(&port_scene(&origins)))
                .filter(|(kept, cheapest)| (kept - cheapest).abs() > EPSILON)
                .collect();
            assert_eq!(dearer, vec![]);
        }
    }

    #[test]
    fn dragged_port_scene_is_nudged_as_if_no_channel_were_remembered() {
        let mut origins = port_scene_origins();
        let mut dragged = port_scene(&origins);
        let mut random = Random(29);
        for _ in 0..PORT_SCENE_DRAGS {
            let id = random.below(PORT_SCENE_SIDE * PORT_SCENE_SIDE);
            let origin = &mut origins[id as usize];
            origin.0 += f64::from(random.below(90)) - 45.0;
            origin.1 += f64::from(random.below(90)) - 45.0;
            add_port_shape(&mut dragged, id, origin.0, origin.1);
            dragged.process_transaction();
            settle(&mut dragged);

            // With nothing changed, a transaction only nudges again, and
            // reports the routes that come out different.
            dragged.connectors.iter_mut().flatten().for_each(|connector| connector.channels.clear());
            assert_eq!(dragged.process_transaction(), &[] as &[u32]);
        }
    }

    #[test]
    fn freed_place_that_gives_no_better_route_leaves_the_route_alone() {
        let mut router = scene();
        add_shape(&mut router, 4, 200.0, 100.0, 100.0, 100.0);
        router.process_transaction();
        let before = points(&router, 0);
        add_shape(&mut router, 4, 200.0, 140.0, 100.0, 100.0);

        assert_eq!(router.process_transaction(), &[] as &[u32]);
        assert_eq!(points(&router, 0), before);
    }

    #[test]
    fn connector_to_a_missing_shape_is_invalid_until_the_shape_appears() {
        let mut router = router();
        add_shape(&mut router, 0, 0.0, 0.0, 100.0, 60.0);
        connect(&mut router, 0, 0, 1);
        router.process_transaction();
        let was_valid = router.route(0).is_some_and(|route| route.valid);
        add_shape(&mut router, 1, 400.0, 0.0, 100.0, 60.0);
        router.process_transaction();

        assert_eq!((was_valid, router.route(0).is_some_and(|route| route.valid)), (false, true));
    }

    #[test]
    fn walled_in_connector_joins_the_shape_centers_and_is_invalid() {
        let mut router = router();
        add_shape(&mut router, 0, 0.0, 0.0, 100.0, 60.0);
        add_shape(&mut router, 1, 400.0, 0.0, 100.0, 60.0);
        for (id, (x, y, width, height)) in [
            (380.0, -40.0, 140.0, 25.0),
            (380.0, 75.0, 140.0, 25.0),
            (365.0, -40.0, 25.0, 140.0),
            (510.0, -40.0, 25.0, 140.0),
        ]
        .into_iter()
        .enumerate()
        {
            add_shape(&mut router, 2 + u32::try_from(id).unwrap_or_default(), x, y, width, height);
        }
        connect(&mut router, 0, 0, 1);
        router.process_transaction();

        assert_eq!(
            router.route(0),
            Some(&Route { points: vec![Point::new(50.0, 30.0), Point::new(450.0, 30.0)], valid: false })
        );
    }

    #[test]
    fn changed_options_reroute_everything() {
        let mut router = scene();
        let options = RouterOptions { shape_buffer_distance: 20.0, ..router.options() };
        assert_eq!(router.set_options(options), Ok(()));

        assert_eq!(router.process_transaction(), &[0, 1]);
    }

    /// Three connectors leave one pin on the right of a shape for three
    /// shapes stacked on the right: the top and the bottom one share their
    /// first stretch with the straight middle one, then turn away from it.
    fn pin_fan(options: RouterOptions) -> Vec<Vec<(f64, f64)>> {
        const OUT: u32 = 2;
        const IN: u32 = 3;
        let mut router = Router { options, ..Router::default() };
        let size = |x, y| Rect::from_origin_size(x, y, 100.0, 100.0);
        let out_pin = [Pin { class_id: OUT, x: 1.0, y: 0.5, directions: Direction::Right.flag() }];
        let in_pin = [Pin { class_id: IN, x: 0.0, y: 0.5, directions: Direction::Left.flag() }];
        assert_eq!(router.set_shape(0, size(0.0, 200.0), &out_pin), Ok(()));
        for (target, y) in [(1, 0.0), (2, 200.0), (3, 400.0)] {
            assert_eq!(router.set_shape(target, size(400.0, y), &in_pin), Ok(()));
            let (source, target_end) =
                (ConnectorEnd { shape: 0, pin_class: OUT }, ConnectorEnd { shape: target, pin_class: IN });
            assert_eq!(router.set_connector(target, source, target_end), Ok(()));
        }
        router.process_transaction();
        (1..=3).map(|connector| points(&router, connector)).collect()
    }

    fn fan_options() -> RouterOptions {
        RouterOptions { shape_buffer_distance: 10.0, ideal_nudging_distance: 5.0, ..RouterOptions::default() }
    }

    /// Whether every route of the fan starts on the shared pin and ends on
    /// the pin of its own shape.
    fn is_fan_on_its_pins(routes: &[Vec<(f64, f64)>]) -> bool {
        let targets = [(400.0, 50.0), (400.0, 250.0), (400.0, 450.0)];
        routes
            .iter()
            .zip(targets)
            .all(|(route, target)| route.first() == Some(&(100.0, 250.0)) && route.last() == Some(&target))
    }

    #[test]
    fn connectors_sharing_a_pin_are_moved_off_it_by_default() {
        let routes = pin_fan(fan_options());

        assert!(!is_fan_on_its_pins(&routes), "{routes:?}");
        let mut starts: Vec<f64> = routes.iter().map(|route| route[0].1).collect();
        starts.dedup();
        assert_eq!(starts, vec![245.0, 250.0, 255.0]);
    }

    #[test]
    fn connectors_stay_on_their_pins_when_connected_segments_are_not_nudged() {
        let routes = pin_fan(RouterOptions { nudge_connected_segments: false, ..fan_options() });

        assert!(is_fan_on_its_pins(&routes), "{routes:?}");
        // The turning connectors leave the pin along the straight one's line.
        assert_eq!((routes[0][1].1, routes[2][1].1), (250.0, 250.0));
    }

    #[test]
    fn connectors_sharing_a_pin_leave_it_as_one_line_when_shared_paths_are_not_nudged() {
        let routes = pin_fan(RouterOptions { nudge_shared_paths: false, ..fan_options() });

        assert!(is_fan_on_its_pins(&routes), "{routes:?}");
        assert_eq!((routes[0][1].1, routes[2][1].1), (250.0, 250.0));
    }

    #[test]
    fn turns_that_only_touch_are_moved_apart_when_touching_segments_are_nudged() {
        let on_pins = RouterOptions { nudge_connected_segments: false, ..fan_options() };
        let touching = pin_fan(on_pins);
        assert_eq!(touching[0][1].0, touching[2][1].0);

        let apart = pin_fan(RouterOptions { nudge_touching_segments: true, ..on_pins });
        assert!(is_fan_on_its_pins(&apart), "{apart:?}");
        assert_eq!((apart[0][1].0 - apart[2][1].0).abs(), 5.0);
    }

    #[test]
    fn negative_option_is_refused() {
        let options = RouterOptions { segment_penalty: -1.0, ..RouterOptions::default() };

        assert_eq!(
            Router::new(options).err(),
            Some(RouterError::InvalidOption { name: "segment_penalty", value: -1.0 })
        );
    }

    #[test]
    fn id_above_the_limit_is_refused() {
        let mut router = router();

        assert_eq!(
            router.set_shape(MAX_ID + 1, Rect::from_origin_size(0.0, 0.0, 1.0, 1.0), &[]),
            Err(RouterError::IdOutOfRange { id: MAX_ID + 1 })
        );
    }

    #[test]
    fn shape_that_is_not_finite_is_refused() {
        let mut router = router();

        assert_eq!(
            router.set_shape(0, Rect::from_origin_size(f64::NAN, 0.0, 1.0, 1.0), &[]),
            Err(RouterError::NotFinite { what: "shape rectangle" })
        );
    }

    #[test]
    fn moved_shape_keeps_its_pins() {
        let mut router = scene();
        assert_eq!(router.move_shape(0, Rect::from_origin_size(0.0, 200.0, 100.0, 60.0)), Ok(true));
        router.process_transaction();

        assert_eq!(points(&router, 0), [(50.0, 230.0), (50.0, 30.0), (450.0, 30.0)]);
    }

    #[test]
    fn moving_a_missing_shape_reports_that_it_is_missing() {
        let mut router = router();

        assert_eq!(router.move_shape(7, Rect::from_origin_size(0.0, 0.0, 1.0, 1.0)), Ok(false));
    }

    #[test]
    fn deleted_connector_is_gone() {
        let mut router = scene();
        assert!(router.delete_connector(0));
        router.process_transaction();

        assert_eq!((router.has_connector(0), router.route(0)), (false, None));
    }
}
