//! Shortest orthogonal path search on the routing [`Grid`].
//!
//! The search is A* (P. E. Hart, N. J. Nilsson, B. Raphael, "A Formal Basis
//! for the Heuristic Determination of Minimum Cost Paths", IEEE Transactions
//! on Systems Science and Cybernetics 4(2), 1968,
//! <https://doi.org/10.1109/TSSC.1968.300136>) over states made of a grid
//! node and the heading it was reached with, which is what lets every bend be
//! charged a penalty. The cost model, route length plus a penalty per bend,
//! is the one of M. Wybrow, K. Marriott, P. J. Stuckey, "Orthogonal Connector
//! Routing", Graph Drawing 2009, <https://doi.org/10.1007/978-3-642-11805-0_22>.
//!
//! Four things keep a query cheap on a large diagram:
//!
//! - Of all the cheapest routes that pass the obstacles the same way, only
//!   one is searched for: the *obstacle-hugging* one of K. Marriott,
//!   P. J. Stuckey, M. Wybrow, "Seeing Around Corners: Fast Orthogonal
//!   Connector Routing", Diagrams 2014, LNCS 8578,
//!   <https://doi.org/10.1007/978-3-662-44043-8_4>. Every segment of it but
//!   the first and the last runs along the side of an obstacle the route
//!   has just passed, the side facing the way the segment before it was
//!   heading: the route turns as early as it can. Their Theorem 1 shows a
//!   cheapest route of that kind always exists, for any cost that grows
//!   with length and bends, and Theorem 2 that it is the only one of its
//!   family. A state therefore remembers whether its segment has touched
//!   such a side yet, and may only turn once it has, which removes the
//!   many equally cheap staircases a search otherwise wades through. Where
//!   exactly a segment runs between two obstacles is for the nudging stage
//!   to decide anyway.
//! - The search moves from crossing to crossing of the visibility segments
//!   (see [`Grid`]), never over the grid lines in between.
//! - The heuristic adds the least number of bends still needed to the
//!   Manhattan distance. Among obstacles that number is found by a flood
//!   over the segments around the goal, a segment being one bend further
//!   than the nearest segment that crosses it, in the manner of the
//!   line-search routers that minimize bends first (K. Mikami, K. Tabuchi,
//!   "A Computer Program for Optimal Routing of Printed Circuit
//!   Conductors", IFIP Congress 1968). The search then does not wander over
//!   the plateau of equally long staircase routes, and a flood that runs
//!   dry shows there is no route without searching for one.
//! - The flood is bidirectional (I. Pohl, "Bi-directional Search", Machine
//!   Intelligence 6, 1971): a second flood spreads from the starts, the
//!   side that has done less work goes next, and both stop where they
//!   meet. A flood from the goals alone covers the whole window before it
//!   reaches a far start, because a few segments run the length of the
//!   diagram; the two halves cover what is within half the bends of either
//!   end, which keeps the work of a long route in proportion to its length.
//!   Past the meeting place the heuristic falls back on the depth the flood
//!   from the goals reached, which is still a lower bound.
//! - The search runs inside a window around the two ends and the window only
//!   grows when [`find_route`] cannot prove the route found inside it optimal.
//!
//! The flood labels far more places than the search then visits, so the two
//! keep their books differently: the labels lie in arrays indexed by the
//! number of the stop (see [`Grid::stop_index`]), which the flood writes
//! front to back, and the states of the search in a small hash table.

use std::cmp::Ordering;
use std::collections::BinaryHeap;

use crate::geometry::{Direction, EPSILON, Point, Rect, interval_gap, ordered};
use crate::grid::{Grid, Node};

const INITIAL_TABLE_CAPACITY: usize = 1 << 10;
const HEADINGS: u64 = 4;
/// Number of values [`Support::index`] takes.
const SUPPORTS: u64 = 3;
/// Routes that cost the same are told apart by a preference for some
/// headings, priced far below any difference in cost that could show: first
/// by the heading the route starts with, then by the headings it turns to.
const START_PREFERENCE: f64 = 1e-3;
const TURN_PREFERENCE: f64 = 1e-6;
/// Marks a crossing the flood from the goals has not labeled.
/// Preferred costs closer than this are the same: far below the least
/// preference, far above what adding up a route in another order changes.
const TIE: f64 = 1e-9;
const UNLABELED: u8 = u8::MAX;
/// The highest label the flood gives; further segments stay unlabeled.
const MAX_BEND_LABEL: u8 = u8::MAX - 2;
/// Marks, in the predecessor byte, a state the search started from. Below
/// it the byte is the heading and the [`Support`] of the state before.
const START_MARKER: u8 = (HEADINGS * SUPPORTS) as u8;
const NO_GOAL: u32 = u32::MAX;
/// How many times the work of the flood from the starts the flood from the
/// goals may do before the other one goes next.
const GOAL_FLOOD_SHARE: usize = 2;

/// A node where a route may start or end, and the price of the stub that
/// joins it to the pin.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Terminal {
    /// The grid node.
    pub node: Node,
    /// Heading of the route at the node: leaving it for a start, arriving at
    /// it for a goal.
    pub direction: Direction,
    /// Length of the stub between the node and the pin.
    pub cost: f64,
    /// Index of the pin the stub leads to, reported back in [`Found`].
    pub pin: u32,
}

/// One shortest path request.
#[derive(Clone, Copy, Debug)]
pub struct Query<'a> {
    /// States the route may start from.
    pub starts: &'a [Terminal],
    /// States the route may end in.
    pub goals: &'a [Terminal],
    /// Positions of the source pins.
    pub sources: &'a [Point],
    /// Positions of the target pins.
    pub targets: &'a [Point],
    /// Cost added for every bend.
    pub bend_penalty: f64,
    /// Whether only obstacle-hugging routes are searched for (see the
    /// module documentation). That is sound when every start and goal lies
    /// on the border of an obstacle of the grid, as the end of a stub out
    /// of a shape does: the segment after a first one cut down to nothing
    /// is then held by that obstacle.
    pub hug: bool,
    /// Obstacles of the grid that no route enters, which the estimate of
    /// the way still to go leads around: the buffered shapes at the two
    /// ends, when the route may not pass through them.
    pub avoid: &'a [Rect],
    /// How far around the pins the first search looks, when that is known
    /// to be needed, from the last search between the same shapes. Too
    /// small a margin only costs a second search.
    pub margin: f64,
    /// When set, only a route cheaper than the one the connector has is
    /// asked for (see [`Shortcut`]).
    pub shortcut: Option<Shortcut<'a>>,
}

/// The question whether obstacles that went away made a kept route too
/// expensive.
///
/// The kept route was the best one while the obstacles stood, so a better
/// route crosses one of the places they left. A state is therefore given up
/// as soon as no route through it and through such a place can be better
/// than the kept route, which leaves a search that stays around those
/// places instead of one over everything between the two ends.
#[derive(Clone, Copy, Debug)]
pub struct Shortcut<'a> {
    /// The [`Found::preferred`] of the kept route: only a route below it
    /// is better.
    pub ceiling: f64,
    /// The rectangles that stopped being obstacles, when the kept route was
    /// the best one until they did. `None` asks for a better route by any
    /// way: obstacles also left before, and it is not known where.
    pub freed: Option<&'a [Rect]>,
}

/// What the segment a state lies on still owes for the route to be
/// obstacle-hugging.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Support {
    /// Nothing: it is the first segment, or it has touched the side it had
    /// to, or the search does not ask for hugging routes.
    Found,
    /// To touch the side of an obstacle that faces the given heading, the
    /// one of the segment before. Until then the route cannot turn.
    Owed(Direction),
}

impl Support {
    const fn index(self) -> u64 {
        match self {
            Self::Found => 0,
            Self::Owed(Direction::Up | Direction::Left) => 1,
            Self::Owed(Direction::Down | Direction::Right) => 2,
        }
    }

    /// The support with the given index of a state heading in `heading`,
    /// which the segment before was heading across.
    const fn from_index(index: u64, heading: Direction) -> Self {
        match (index, heading.is_horizontal()) {
            (0, _) => Self::Found,
            (1, true) => Self::Owed(Direction::Up),
            (1, false) => Self::Owed(Direction::Left),
            (_, true) => Self::Owed(Direction::Down),
            (_, false) => Self::Owed(Direction::Right),
        }
    }
}

/// The predecessor byte that names a state by its heading and support.
const fn state_code(direction: Direction, support: Support) -> u8 {
    direction as u8 + HEADINGS as u8 * support.index() as u8
}

/// A route found by [`find_route`].
#[derive(Clone, Debug, PartialEq)]
pub struct Found {
    /// Grid nodes from the start terminal to the goal terminal.
    pub nodes: Vec<Node>,
    /// Total cost: both stubs, the length in between and the bend penalties.
    pub cost: f64,
    /// Pin of the start terminal the route leaves from.
    pub source_pin: u32,
    /// Pin of the goal terminal the route arrives at.
    pub target_pin: u32,
    /// How far around the pins the search that found the route looked.
    pub margin: f64,
    /// The cost with the preferences that break ties between equally cheap
    /// routes added: what the search minimizes.
    pub preferred: f64,
}

/// The inclusive range of columns and rows a search may use.
#[derive(Clone, Copy, Debug)]
struct Window {
    first_column: u32,
    last_column: u32,
    first_row: u32,
    last_row: u32,
}

impl Window {
    fn width(self) -> u64 {
        u64::from(self.last_column - self.first_column) + 1
    }

    fn contains(self, node: Node) -> bool {
        (self.first_column..=self.last_column).contains(&node.column)
            && (self.first_row..=self.last_row).contains(&node.row)
    }

    /// The first and last line a horizontal or vertical segment may cross.
    fn bounds(self, is_horizontal: bool) -> (u32, u32) {
        if is_horizontal { (self.first_column, self.last_column) } else { (self.first_row, self.last_row) }
    }

    fn key(self, node: Node, direction: Direction, support: Support) -> u64 {
        let cell = u64::from(node.row - self.first_row) * self.width() + u64::from(node.column - self.first_column);
        (cell * HEADINGS + direction as u64) * SUPPORTS + support.index()
    }

    fn state(self, key: u64) -> (Node, Direction, Support) {
        let (key, support) = (key / SUPPORTS, key % SUPPORTS);
        let cell = key / HEADINGS;
        // Both quotients fit `u32`: they are offsets inside the window.
        #[expect(clippy::cast_possible_truncation, reason = "offsets inside a u32 window")]
        let node = Node {
            column: self.first_column + (cell % self.width()) as u32,
            row: self.first_row + (cell / self.width()) as u32,
        };
        let direction = Direction::from_index((key % HEADINGS) as u8);
        (node, direction, Support::from_index(support, direction))
    }
}

/// An entry of the open list.
#[derive(Clone, Copy, Debug)]
struct Entry {
    /// Cost so far plus the heuristic; for a goal entry, the final cost.
    priority: f64,
    cost: f64,
    key: u64,
    goal: u32,
}

impl PartialEq for Entry {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for Entry {}

impl PartialOrd for Entry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Entry {
    /// `BinaryHeap` pops the greatest entry: the lowest priority, then the
    /// deepest state, then the lowest key so that ties resolve the same way
    /// on every run.
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .priority
            .total_cmp(&self.priority)
            .then_with(|| self.cost.total_cmp(&other.cost))
            .then_with(|| other.key.cmp(&self.key))
    }
}

/// What a search knows about one state.
#[derive(Clone, Copy, Debug)]
struct Slot {
    key: u64,
    /// Cheapest cost the state was reached with so far.
    cost: f64,
    /// The search that wrote the slot; see [`StateTable::generation`].
    stamp: u32,
    /// The [`state_code`] of the state this one was reached from, or the
    /// start it is.
    previous: u8,
    /// Whether the cheapest way to the state crosses a place an obstacle
    /// left; only kept for a [`Shortcut`].
    has_crossed: bool,
}

const EMPTY_SLOT: Slot = Slot { key: 0, cost: f64::INFINITY, stamp: 0, previous: 0, has_crossed: false };

/// Per-state bookkeeping of one search, reused between searches: an open
/// addressing hash table from state keys to [`Slot`]s.
///
/// A search touches a few hundred states of a window that may hold millions,
/// so the table is sized by the states touched and stays in the processor
/// cache. A generation stamp marks the slots written by the current search,
/// so starting a search costs nothing however large the previous one was.
#[derive(Debug, Default)]
struct StateTable {
    generation: u32,
    slots: Vec<Slot>,
    /// Capacity in use, minus one. The capacity is a power of two.
    mask: usize,
    used: usize,
}

impl StateTable {
    /// Forgets every state. The capacity follows the size of the previous
    /// search, so one large search does not spread the next small ones over
    /// a large table.
    fn begin(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        if self.generation == 0 {
            self.slots.fill(EMPTY_SLOT);
            self.generation = 1;
        }
        let capacity = (self.used * 4).next_power_of_two().max(INITIAL_TABLE_CAPACITY);
        if self.slots.len() < capacity {
            self.slots.resize(capacity, EMPTY_SLOT);
        }
        self.mask = capacity - 1;
        self.used = 0;
    }

    /// The slot of the state `key`, created with an infinite cost if the
    /// current search has not touched it yet.
    fn slot(&mut self, key: u64) -> usize {
        if (self.used + 1) * 2 > self.mask + 1 {
            self.grow();
        }
        let slot = self.probe(key);
        if self.slots[slot].stamp != self.generation {
            self.slots[slot] = Slot { key, stamp: self.generation, ..EMPTY_SLOT };
            self.used += 1;
        }
        slot
    }

    /// First slot that holds `key` or is free, by linear probing.
    fn probe(&self, key: u64) -> usize {
        // Fibonacci hashing; only the low bits kept by the mask matter.
        let mut slot = (key.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 20) as usize & self.mask;
        while self.slots[slot].stamp == self.generation && self.slots[slot].key != key {
            slot = (slot + 1) & self.mask;
        }
        slot
    }

    fn grow(&mut self) {
        let capacity = (self.mask + 1) * 2;
        let mut live = Vec::with_capacity(self.used);
        for slot in &mut self.slots[..=self.mask] {
            if slot.stamp == self.generation {
                live.push(*slot);
                slot.stamp = 0;
            }
        }
        if self.slots.len() < capacity {
            self.slots.resize(capacity, EMPTY_SLOT);
        }
        self.mask = capacity - 1;
        for moved in live {
            let slot = self.probe(moved.key);
            self.slots[slot] = moved;
        }
    }
}

/// The labels of a flood from the goals or from the starts: for the
/// horizontal and for the vertical segment through every stop, the least
/// number of bends from it to a goal, or to a start, and [`UNLABELED`] where
/// the flood did not get.
///
/// A label is found at the [`Grid::stop_index`] of its stop. The stops of a
/// segment are numbered in a row, so labeling a segment is a run of writes
/// to neighboring bytes, and the arrays are as long as the grid has stops,
/// not crossings.
#[derive(Debug, Default)]
struct Labels {
    /// The labels of the vertical segments, then of the horizontal ones.
    by_orientation: [Vec<u8>; 2],
    /// The stretches the current search labeled: orientation, first and last
    /// index. Wiping these, not the arrays, is what starting a search costs.
    labeled: Vec<(bool, usize, usize)>,
}

impl Labels {
    /// Forgets every label and makes room for the stops of `grid`.
    fn begin(&mut self, grid: &Grid) {
        for (is_horizontal, first, last) in self.labeled.drain(..) {
            if let Some(stretch) = self.by_orientation[usize::from(is_horizontal)].get_mut(first..=last) {
                stretch.fill(UNLABELED);
            }
        }
        for is_horizontal in [false, true] {
            let labels = &mut self.by_orientation[usize::from(is_horizontal)];
            let count = grid.stop_count(is_horizontal);
            if labels.len() < count {
                labels.resize(count, UNLABELED);
            }
        }
    }

    fn get(&self, is_horizontal: bool, index: usize) -> u8 {
        self.by_orientation[usize::from(is_horizontal)].get(index).copied().unwrap_or(UNLABELED)
    }

    fn set(&mut self, is_horizontal: bool, index: usize, label: u8) {
        if let Some(slot) = self.by_orientation[usize::from(is_horizontal)].get_mut(index) {
            *slot = label;
        }
    }
}

/// One of the two floods of a search: from the goals, or from the starts.
#[derive(Debug, Default)]
struct Flood {
    labels: Labels,
    /// Segments the flood labels next, each named by a crossing on it and
    /// whether it is horizontal, and those after them.
    frontier: Vec<(Node, bool)>,
    next_frontier: Vec<(Node, bool)>,
    /// The label the segments of `frontier` get.
    level: u8,
    /// Number of stops visited so far, which is what the flood has cost.
    work: usize,
}

impl Flood {
    /// Starts the flood over at the segments through `terminals`.
    fn begin<'a>(&mut self, grid: &Grid, window: Window, terminals: impl IntoIterator<Item = &'a Terminal>) {
        self.labels.begin(grid);
        self.frontier.clear();
        self.frontier.extend(
            terminals
                .into_iter()
                .filter(|terminal| window.contains(terminal.node))
                .map(|terminal| (terminal.node, terminal.direction.is_horizontal())),
        );
        self.level = 0;
        self.work = 0;
    }

    /// Whether the flood can still spread.
    fn is_alive(&self) -> bool {
        !self.frontier.is_empty() && self.level <= MAX_BEND_LABEL
    }

    /// Labels the segments of the frontier, and stops short when one of
    /// them is, or crosses, a segment `other` has labeled. Returns whether
    /// that happened, that is, whether the two floods have met.
    ///
    /// Stopping short leaves segments of this level unlabeled, which is
    /// why [`Flood::level`] only goes up once a level is complete: it is
    /// what every unlabeled segment is at least.
    fn advance(&mut self, grid: &Grid, window: Window, other: &Labels) -> bool {
        let Self { labels, frontier, next_frontier, level, work } = self;
        next_frontier.clear();
        for &(node, is_horizontal) in frontier.iter() {
            let own = grid.stop_index(node, is_horizontal);
            if labels.get(is_horizontal, own) != UNLABELED {
                continue;
            }
            labels.set(is_horizontal, own, *level);
            let mut has_met = other.get(is_horizontal, own) != UNLABELED;
            let (mut first, mut last) = (own, own);
            grid.for_each_stop(node, is_horizontal, window.bounds(is_horizontal), |stop, index| {
                labels.set(is_horizontal, index, *level);
                (first, last) = (first.min(index), last.max(index));
                let crossing = grid.stop_index(stop, !is_horizontal);
                has_met |= other.get(!is_horizontal, crossing) != UNLABELED;
                if labels.get(!is_horizontal, crossing) == UNLABELED {
                    next_frontier.push((stop, !is_horizontal));
                }
            });
            labels.labeled.push((is_horizontal, first, last));
            *work += last - first + 1;
            if has_met {
                return true;
            }
        }
        std::mem::swap(frontier, next_frontier);
        *level += 1;
        false
    }
}

/// Buffers a search needs, kept between searches to avoid allocating.
/// Create one per thread.
#[derive(Debug, Default)]
pub struct SearchScratch {
    table: StateTable,
    open: BinaryHeap<Entry>,
    from_goals: Flood,
    from_starts: Flood,
}

impl SearchScratch {
    /// Creates empty buffers.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
}

/// How much less a heading is liked than the best liked one.
///
/// Between equally cheap routes libavoid is observed to pick the one that
/// leaves the source vertically, and to pass an obstacle below rather than
/// above and right rather than left. Ranking the headings this way gives the
/// same routes in those cases.
const fn preference(direction: Direction) -> f64 {
    match direction {
        Direction::Down => 0.0,
        Direction::Up => 1.0,
        Direction::Right => 2.0,
        Direction::Left => 3.0,
    }
}

/// The least number of bends a route heading in `direction` needs to reach a
/// point `dx`, `dy` away, whatever the obstacles.
fn least_bends(direction: Direction, dx: f64, dy: f64) -> f64 {
    let (ahead, aside) = match direction {
        Direction::Up => (-dy, dx),
        Direction::Right => (dx, dy),
        Direction::Down => (dy, dx),
        Direction::Left => (-dx, dy),
    };
    if aside.abs() <= EPSILON {
        // Straight ahead, or directly behind: around and back onto the line.
        if ahead >= -EPSILON { 0.0 } else { 3.0 }
    } else if ahead >= -EPSILON {
        1.0
    } else {
        2.0
    }
}

struct Search<'a> {
    grid: &'a Grid,
    query: &'a Query<'a>,
    window: Window,
    /// Lower bound of the bends from a segment the flood from the goals left
    /// unlabeled.
    beyond_labels: u8,
    scratch: &'a mut SearchScratch,
}

impl Search<'_> {
    fn position(&self, node: Node) -> Point {
        Point::new(self.grid.xs()[node.column as usize], self.grid.ys()[node.row as usize])
    }

    /// Labels the segments around the goals with the least number of bends
    /// a route running along them still needs: none on a segment that leads
    /// into a goal, one more on every segment that crosses a labeled one.
    /// A second flood spreads from the starts the same way, the two take
    /// turns so that neither does much more work than the other, and both
    /// stop where they meet. Returns whether they do, that is, whether a
    /// route exists in the window.
    fn label_bends(&mut self) -> bool {
        let (grid, window, query) = (self.grid, self.window, self.query);
        let SearchScratch { from_goals, from_starts, .. } = &mut *self.scratch;
        from_goals.begin(grid, window, query.goals);
        from_starts.begin(grid, window, query.starts);

        let mut has_met = false;
        while !has_met && from_goals.is_alive() && from_starts.is_alive() {
            // The labels of the flood from the goals are the ones the
            // search reads, so that flood is given the larger share.
            has_met = if from_goals.work <= GOAL_FLOOD_SHARE * from_starts.work {
                from_goals.advance(grid, window, &from_starts.labels)
            } else {
                from_starts.advance(grid, window, &from_goals.labels)
            };
        }
        // A segment the flood from the goals stopped short of is at least
        // as many bends away as the level it was at.
        self.beyond_labels = from_goals.level;
        // A flood that has run dry has labeled everything a route from its
        // side can reach, without finding the other side.
        has_met || (!from_goals.frontier.is_empty() && !from_starts.frontier.is_empty())
    }

    /// A lower bound of the cost from the state to any target pin, given a
    /// lower bound of the bends still to come. It never overestimates, so
    /// the first goal popped is optimal.
    ///
    /// A route ends with the stub of a goal, so what is left of it is at
    /// least the way to where that stub starts, around the obstacles of
    /// [`Query::avoid`], and the stub.
    fn heuristic(&self, node: Node, direction: Direction, bends: f64) -> f64 {
        let position = self.position(node);
        let query = self.query;
        query
            .goals
            .iter()
            .map(|goal| {
                let exit = self.position(goal.node);
                let target = query.targets.get(goal.pin as usize).copied().unwrap_or(exit);
                let around = least_bends(direction, target.x - position.x, target.y - position.y);
                let detour = query.avoid.iter().map(|rect| detour_around(*rect, position, exit)).fold(0.0, f64::max);
                position.manhattan(exit) + detour + goal.cost + query.bend_penalty * around.max(bends)
            })
            .fold(f64::INFINITY, f64::min)
    }

    /// A lower bound of the cost from `position` to a target pin by way of
    /// a place an obstacle left.
    fn way_through(&self, shortcut: &Shortcut<'_>, position: Point) -> f64 {
        let Some(freed) = shortcut.freed else { return 0.0 };
        let mut least = f64::INFINITY;
        for rect in freed {
            for target in self.query.targets {
                let (low_x, high_x) = ordered(position.x, target.x);
                let (low_y, high_y) = ordered(position.y, target.y);
                let aside =
                    interval_gap(low_x, high_x, rect.x0, rect.x1) + interval_gap(low_y, high_y, rect.y0, rect.y1);
                least = least.min(position.manhattan(*target) + 2.0 * aside);
            }
        }
        least
    }

    fn relax(
        &mut self,
        node: Node,
        direction: Direction,
        support: Support,
        cost: f64,
        previous: u8,
        has_crossed: bool,
    ) {
        let is_horizontal = direction.is_horizontal();
        let label = match self.scratch.from_goals.labels.get(is_horizontal, self.grid.stop_index(node, is_horizontal)) {
            UNLABELED => self.beyond_labels,
            label => label,
        };
        let key = self.window.key(node, direction, support);
        let slot = self.scratch.table.slot(key);
        if cost >= self.scratch.table.slots[slot].cost - EPSILON {
            return;
        }
        let priority = cost + self.heuristic(node, direction, f64::from(label));
        if let Some(shortcut) = &self.query.shortcut {
            // A cheaper way to the state that has not crossed yet stands
            // for a dearer one that has: whatever the dearer one goes on to
            // reach below the ceiling, the cheaper one reaches too, by a
            // route that then has to cross later.
            let least = if has_crossed {
                priority
            } else {
                priority.max(cost + self.way_through(shortcut, self.position(node)))
            };
            if least >= shortcut.ceiling - TIE {
                return;
            }
        }
        self.scratch.table.slots[slot].cost = cost;
        self.scratch.table.slots[slot].previous = previous;
        self.scratch.table.slots[slot].has_crossed = has_crossed;
        self.scratch.open.push(Entry { priority, cost, key, goal: NO_GOAL });
    }

    /// Returns the cheapest route in the window and its cost with the
    /// preferences that broke ties included.
    fn run(&mut self) -> Option<(Found, f64)> {
        self.scratch.table.begin();
        self.scratch.open.clear();
        if !self.label_bends() {
            return None;
        }
        for (index, start) in self.query.starts.iter().enumerate() {
            let Ok(index) = u8::try_from(index) else { break };
            if index > u8::MAX - START_MARKER || !self.window.contains(start.node) {
                continue;
            }
            let cost = start.cost + START_PREFERENCE * preference(start.direction);
            let pin = self.query.sources.get(start.pin as usize).copied();
            let has_crossed = pin.is_some_and(|pin| self.crosses_freed(pin, self.position(start.node)));
            self.relax(start.node, start.direction, Support::Found, cost, START_MARKER + index, has_crossed);
        }
        while let Some(entry) = self.scratch.open.pop() {
            if entry.goal != NO_GOAL {
                return Some((self.trace(entry), entry.priority));
            }
            let slot = self.scratch.table.slot(entry.key);
            if entry.cost > self.scratch.table.slots[slot].cost + EPSILON {
                continue;
            }
            let has_crossed = self.scratch.table.slots[slot].has_crossed;
            let (node, direction, support) = self.window.state(entry.key);
            self.offer_goals(entry, node, direction, support);
            self.expand(entry, node, direction, support, has_crossed);
        }
        None
    }

    /// Queues the completed route for every goal the state satisfies. The
    /// route only counts as found once that entry is popped, by which time
    /// no cheaper way into any goal remains.
    ///
    /// A route may also reach a goal node sideways and turn into the stub
    /// there, at the price of a bend, as long as there is a stub to turn
    /// into. The segment it arrives on is then not its last one and has to
    /// have found its support, as before any other turn.
    fn offer_goals(&mut self, entry: Entry, node: Node, direction: Direction, support: Support) {
        for (index, goal) in self.query.goals.iter().enumerate() {
            if goal.node != node || direction == goal.direction.reversed() {
                continue;
            }
            let turns = direction != goal.direction;
            if turns && (goal.cost <= EPSILON || support != Support::Found) {
                continue;
            }
            let Ok(goal_index) = u32::try_from(index) else { continue };
            let bend = if turns { self.query.bend_penalty } else { 0.0 };
            let priority = entry.cost + goal.cost + bend;
            self.scratch.open.push(Entry { priority, cost: entry.cost, key: entry.key, goal: goal_index });
        }
    }

    /// Whether the stretch from `from` to `to` crosses a place an obstacle
    /// left, when the search is for a [`Shortcut`].
    fn crosses_freed(&self, from: Point, to: Point) -> bool {
        self.query.shortcut.is_some_and(|shortcut| {
            shortcut.freed.is_none_or(|freed| freed.iter().any(|rect| rect.interior_crossed_by(from, to)))
        })
    }

    fn expand(&mut self, entry: Entry, node: Node, direction: Direction, support: Support, has_crossed: bool) {
        let here = self.position(node);
        // Straight on to the next crossing, then the two turns. A route
        // never reverses in place, and a segment that still owes its
        // support cannot end here.
        let turns: &[u8] = if support == Support::Found { &[0, 1, 3] } else { &[0] };
        for &turn in turns {
            let heading = Direction::from_index(direction as u8 + turn);
            let Some(next) = self.grid.next_stop(node, heading).filter(|next| self.window.contains(*next)) else {
                continue;
            };
            let bend = if turn == 0 { 0.0 } else { self.query.bend_penalty + TURN_PREFERENCE * preference(heading) };
            let there = self.position(next);
            let cost = entry.cost + here.manhattan(there) + bend;
            let reached = self.support_at(node, next, direction, support, turn != 0);
            let crosses = has_crossed || self.crosses_freed(here, there);
            self.relax(next, heading, reached, cost, state_code(direction, support), crosses);
        }
    }

    /// What the segment owes once it reaches `next` from `node`: what it
    /// owed before, or after a turn owes to the heading it turned from,
    /// unless the stretch between the two touches the side it has to.
    fn support_at(&self, node: Node, next: Node, direction: Direction, support: Support, turns: bool) -> Support {
        let owed_to = match support {
            _ if !self.query.hug => return Support::Found,
            _ if turns => direction,
            Support::Owed(heading) => heading,
            Support::Found => return Support::Found,
        };
        if self.grid.is_supported(node, next, owed_to) { Support::Found } else { Support::Owed(owed_to) }
    }

    /// Walks back from the goal state to the start, collecting the nodes
    /// and the cost of the route without the tie-breaking preferences.
    fn trace(&mut self, goal_entry: Entry) -> Found {
        let goal = self.query.goals.get(goal_entry.goal as usize);
        let (_, arrival, _) = self.window.state(goal_entry.key);
        let mut bends = u32::from(goal.is_some_and(|goal| goal.direction != arrival));
        let mut length = 0.0;
        let mut nodes = Vec::new();
        let mut key = goal_entry.key;
        let start = loop {
            let (node, direction, _) = self.window.state(key);
            nodes.push(node);
            let slot = self.scratch.table.slot(key);
            let previous = self.scratch.table.slots[slot].previous;
            if previous >= START_MARKER {
                break self.query.starts.get(usize::from(previous - START_MARKER));
            }
            // The state was reached from the nearest stop behind it, which
            // is also the nearest stop when looking back.
            let Some(behind) = self.grid.next_stop(node, direction.reversed()) else { break None };
            length += self.position(node).manhattan(self.position(behind));
            let before = Direction::from_index(previous);
            bends += u32::from(before != direction);
            key = self.window.key(behind, before, Support::from_index(u64::from(previous) / HEADINGS, before));
        };
        nodes.reverse();
        let stubs = start.map_or(0.0, |start| start.cost) + goal.map_or(0.0, |goal| goal.cost);
        Found {
            nodes,
            cost: stubs + length + self.query.bend_penalty * f64::from(bends),
            source_pin: start.map_or(0, |start| start.pin),
            target_pin: goal.map_or(0, |goal| goal.pin),
            margin: 0.0,
            preferred: goal_entry.priority,
        }
    }
}

/// How much longer than the straight distance a route from `from` to `to`
/// is for having to pass `rect` without entering it: nothing, unless the two
/// points face each other across the rectangle.
fn detour_around(rect: Rect, from: Point, to: Point) -> f64 {
    let (low_x, high_x) = ordered(from.x, to.x);
    let (low_y, high_y) = ordered(from.y, to.y);
    let is_across_x = low_x <= rect.x0 + EPSILON && high_x >= rect.x1 - EPSILON;
    let is_across_y = low_y <= rect.y0 + EPSILON && high_y >= rect.y1 - EPSILON;
    if is_across_x && low_y > rect.y0 + EPSILON && high_y < rect.y1 - EPSILON {
        2.0 * (low_y - rect.y0).min(rect.y1 - high_y)
    } else if is_across_y && low_x > rect.x0 + EPSILON && high_x < rect.x1 - EPSILON {
        2.0 * (low_x - rect.x0).min(rect.x1 - high_x)
    } else {
        0.0
    }
}

/// The window holding every line within `margin` of the box `low`-`high`,
/// and the distance from the box to the nearest line left out (infinite when
/// the window is the whole grid).
fn window_around(grid: &Grid, low: Point, high: Point, margin: f64) -> Option<(Window, f64)> {
    let (xs, ys) = (grid.xs(), grid.ys());
    let first_column = xs.partition_point(|&x| x < low.x - margin - EPSILON);
    let end_column = xs.partition_point(|&x| x <= high.x + margin + EPSILON);
    let first_row = ys.partition_point(|&y| y < low.y - margin - EPSILON);
    let end_row = ys.partition_point(|&y| y <= high.y + margin + EPSILON);
    if first_column >= end_column || first_row >= end_row {
        return None;
    }
    let mut slack = f64::INFINITY;
    if first_column > 0 {
        slack = slack.min(low.x - xs[first_column - 1]);
    }
    if end_column < xs.len() {
        slack = slack.min(xs[end_column] - high.x);
    }
    if first_row > 0 {
        slack = slack.min(low.y - ys[first_row - 1]);
    }
    if end_row < ys.len() {
        slack = slack.min(ys[end_row] - high.y);
    }
    let window = Window {
        first_column: u32::try_from(first_column).ok()?,
        last_column: u32::try_from(end_column - 1).ok()?,
        first_row: u32::try_from(first_row).ok()?,
        last_row: u32::try_from(end_row - 1).ok()?,
    };
    Some((window, slack))
}

/// Finds a cheapest route for `query`, or `None` when no route exists.
///
/// The route is searched in a window around the pins. A route that leaves a
/// window whose nearest excluded line is `slack` away from the pins' bounding
/// box is at least `2 * slack` longer than the straight distance between the
/// pins, so a route costing no more than that bound is optimal on the whole
/// grid. Otherwise the cost found tells how far the window has to reach for
/// the bound to hold, and one more search settles it.
#[must_use]
pub fn find_route(grid: &Grid, query: &Query<'_>, scratch: &mut SearchScratch) -> Option<Found> {
    let pins = || query.sources.iter().chain(query.targets);
    let terminals =
        query.starts.iter().chain(query.goals).map(|terminal| {
            Point::new(grid.xs()[terminal.node.column as usize], grid.ys()[terminal.node.row as usize])
        });
    let (mut low, mut high) =
        (Point::new(f64::INFINITY, f64::INFINITY), Point::new(f64::NEG_INFINITY, f64::NEG_INFINITY));
    for point in pins().copied().chain(terminals) {
        low = Point::new(low.x.min(point.x), low.y.min(point.y));
        high = Point::new(high.x.max(point.x), high.y.max(point.y));
    }
    let direct = query
        .sources
        .iter()
        .flat_map(|source| query.targets.iter().map(|target| source.manhattan(*target)))
        .fold(f64::INFINITY, f64::min);
    if !direct.is_finite() || query.starts.is_empty() || query.goals.is_empty() {
        return None;
    }

    let ceiling = query.shortcut.map_or(f64::INFINITY, |shortcut| shortcut.ceiling);
    let mut margin = (2.0 * query.bend_penalty + 16.0).max(query.margin);
    if ceiling.is_finite() {
        // Wide enough for the first search to settle it: a route that
        // leaves the window then costs the ceiling at least.
        margin = margin.max((ceiling - direct) / 2.0 + 1.0);
    }
    loop {
        let (window, slack) = window_around(grid, low, high, margin)?;
        let found = Search { grid, query, window, beyond_labels: UNLABELED, scratch }.run();
        match found {
            Some((_, cost)) if cost >= ceiling - TIE => return None,
            Some((route, cost)) if cost <= direct + 2.0 * slack + EPSILON => return Some(Found { margin, ..route }),
            Some((_, cost)) => margin = (2.0 * margin).max((cost - direct) / 2.0 + 1.0),
            None if slack.is_infinite() || direct + 2.0 * slack >= ceiling - TIE => return None,
            None => margin *= 4.0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry::Rect;
    use crate::grid::sort_lines;

    const PENALTY: f64 = 10.0;

    fn grid(obstacles: &[Rect], extra: &[Point]) -> Grid {
        let mut xs: Vec<f64> = obstacles.iter().flat_map(|rect| [rect.x0, rect.x1]).collect();
        let mut ys: Vec<f64> = obstacles.iter().flat_map(|rect| [rect.y0, rect.y1]).collect();
        xs.extend(extra.iter().map(|point| point.x));
        ys.extend(extra.iter().map(|point| point.y));
        sort_lines(&mut xs);
        sort_lines(&mut ys);
        Grid::build(&xs, &ys, obstacles, extra.iter().copied())
    }

    /// Routes between two free points that may leave and arrive in any direction.
    fn route(grid: &Grid, from: Point, to: Point) -> Option<Found> {
        let terminals = |point: Point| -> Vec<Terminal> {
            let node = grid.node_at(point.x, point.y).unwrap_or(Node { column: 0, row: 0 });
            Direction::ALL.iter().map(|&direction| Terminal { node, direction, cost: 0.0, pin: 0 }).collect()
        };
        let (starts, goals) = (terminals(from), terminals(to));
        let query = Query {
            starts: &starts,
            goals: &goals,
            sources: &[from],
            targets: &[to],
            bend_penalty: PENALTY,
            hug: false,
            avoid: &[],
            margin: 0.0,
            shortcut: None,
        };
        find_route(grid, &query, &mut SearchScratch::new())
    }

    #[test]
    fn find_route_should_go_straight_between_aligned_points() {
        let (from, to) = (Point::new(0.0, 0.0), Point::new(100.0, 0.0));
        let found = route(&grid(&[], &[from, to]), from, to);
        assert_eq!(found.map(|route| route.cost), Some(100.0));
    }

    #[test]
    fn find_route_should_take_one_bend_between_diagonal_points() {
        let (from, to) = (Point::new(0.0, 0.0), Point::new(100.0, 50.0));
        let found = route(&grid(&[], &[from, to]), from, to);
        assert_eq!(found.map(|route| route.cost), Some(150.0 + PENALTY));
    }

    #[test]
    fn find_route_should_detour_around_an_obstacle() {
        let (from, to) = (Point::new(0.0, 50.0), Point::new(200.0, 50.0));
        let wall = Rect { x0: 90.0, y0: 0.0, x1: 110.0, y1: 80.0 };
        let found = route(&grid(&[wall], &[from, to]), from, to);
        // Down to the bottom of the wall, across and back up: 30 extra each
        // way and two bends, since the route may leave in any direction.
        assert_eq!(found.map(|route| route.cost), Some(200.0 + 60.0 + 2.0 * PENALTY));
    }

    /// The query of `route`, asking only for a route better than `ceiling`
    /// that passes a place of `freed`.
    fn shortcut(grid: &Grid, from: Point, to: Point, ceiling: f64, freed: Option<&[Rect]>) -> Option<Found> {
        let terminals = |point: Point| -> Vec<Terminal> {
            let node = grid.node_at(point.x, point.y).unwrap_or(Node { column: 0, row: 0 });
            Direction::ALL.iter().map(|&direction| Terminal { node, direction, cost: 0.0, pin: 0 }).collect()
        };
        let (starts, goals) = (terminals(from), terminals(to));
        let query = Query {
            starts: &starts,
            goals: &goals,
            sources: &[from],
            targets: &[to],
            bend_penalty: PENALTY,
            hug: false,
            avoid: &[],
            margin: 0.0,
            shortcut: Some(Shortcut { ceiling, freed }),
        };
        find_route(grid, &query, &mut SearchScratch::new())
    }

    #[test]
    fn find_route_should_keep_a_route_that_no_freed_place_improves() {
        let (from, to) = (Point::new(0.0, 50.0), Point::new(200.0, 50.0));
        let wall = Rect { x0: 90.0, y0: 0.0, x1: 110.0, y1: 80.0 };
        let grid = grid(&[wall], &[from, to]);
        let kept = route(&grid, from, to).map(|found| found.preferred).unwrap_or_default();
        let freed = [Rect { x0: 90.0, y0: 80.0, x1: 110.0, y1: 200.0 }];

        assert_eq!(shortcut(&grid, from, to, kept, Some(&freed)), None);
    }

    #[test]
    fn find_route_should_find_the_better_route_through_a_freed_place() {
        let (from, to) = (Point::new(0.0, 50.0), Point::new(200.0, 50.0));
        let freed = [Rect { x0: 90.0, y0: 0.0, x1: 110.0, y1: 80.0 }];
        let grid = grid(&[], &[from, to]);
        let dearer = 200.0 + 60.0 + 2.0 * PENALTY;

        assert_eq!(shortcut(&grid, from, to, dearer, Some(&freed)).map(|found| found.cost), Some(200.0));
    }

    #[test]
    fn find_route_should_ignore_a_better_route_that_misses_every_freed_place() {
        let (from, to) = (Point::new(0.0, 50.0), Point::new(200.0, 50.0));
        let freed = [Rect { x0: 500.0, y0: 500.0, x1: 520.0, y1: 520.0 }];
        let grid = grid(&[], &[from, to]);

        assert_eq!(shortcut(&grid, from, to, 280.0, Some(&freed)), None);
    }

    #[test]
    fn find_route_should_find_a_better_route_anywhere_when_no_freed_place_is_named() {
        let (from, to) = (Point::new(0.0, 50.0), Point::new(200.0, 50.0));
        let grid = grid(&[], &[from, to]);

        assert_eq!(shortcut(&grid, from, to, 280.0, None).map(|found| found.cost), Some(200.0));
        assert_eq!(shortcut(&grid, from, to, 200.0, None), None);
    }

    #[test]
    fn detour_around_should_be_twice_the_shorter_way_round_a_rectangle_between_the_points() {
        let rect = Rect { x0: 40.0, y0: 0.0, x1: 60.0, y1: 100.0 };

        assert_eq!(detour_around(rect, Point::new(0.0, 30.0), Point::new(100.0, 40.0)), 60.0);
        assert_eq!(detour_around(rect, Point::new(0.0, 80.0), Point::new(100.0, 70.0)), 40.0);
    }

    #[test]
    fn detour_around_should_be_nothing_when_a_straight_way_passes_the_rectangle() {
        let rect = Rect { x0: 40.0, y0: 0.0, x1: 60.0, y1: 100.0 };

        assert_eq!(detour_around(rect, Point::new(0.0, 30.0), Point::new(100.0, 120.0)), 0.0);
        assert_eq!(detour_around(rect, Point::new(0.0, 30.0), Point::new(30.0, 40.0)), 0.0);
    }

    #[test]
    fn find_route_should_report_no_route_into_an_enclosure() {
        let (from, to) = (Point::new(0.0, 50.0), Point::new(200.0, 50.0));
        let walls = [
            Rect { x0: 150.0, y0: 0.0, x1: 250.0, y1: 20.0 },
            Rect { x0: 150.0, y0: 80.0, x1: 250.0, y1: 100.0 },
            Rect { x0: 150.0, y0: 0.0, x1: 170.0, y1: 100.0 },
            Rect { x0: 230.0, y0: 0.0, x1: 250.0, y1: 100.0 },
        ];
        assert_eq!(route(&grid(&walls, &[from, to]), from, to), None);
    }

    #[test]
    fn find_route_should_find_the_optimum_outside_the_first_window() {
        // The only way around the long wall lies far outside the pins' box.
        let (from, to) = (Point::new(0.0, 0.0), Point::new(100.0, 0.0));
        let wall = Rect { x0: 40.0, y0: -1000.0, x1: 60.0, y1: 400.0 };
        let found = route(&grid(&[wall], &[from, to]), from, to);
        assert_eq!(found.map(|route| route.cost), Some(100.0 + 800.0 + 2.0 * PENALTY));
    }

    /// A reproducible stream of numbers below a bound.
    struct Random(u32);

    impl Random {
        fn below(&mut self, bound: u32) -> f64 {
            self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            f64::from((self.0 >> 8) % bound)
        }
    }

    /// Rectangles on a coarse raster, so that many share a line, touch or
    /// overlap.
    fn random_obstacles(random: &mut Random, count: usize) -> Vec<Rect> {
        (0..count)
            .map(|_| {
                let (x0, y0) = (random.below(60) * 10.0, random.below(60) * 10.0);
                Rect { x0, y0, x1: x0 + 20.0 + random.below(10) * 10.0, y1: y0 + 20.0 + random.below(10) * 10.0 }
            })
            .collect()
    }

    /// The middles of the sides of `obstacle` that lie in no other obstacle,
    /// each with the heading out of the obstacle.
    fn side_middles(obstacles: &[Rect], obstacle: Rect) -> Vec<(Point, Direction)> {
        let (x, y) = ((obstacle.x0 + obstacle.x1) / 2.0, (obstacle.y0 + obstacle.y1) / 2.0);
        let middles = [
            (Point::new(x, obstacle.y0), Direction::Up),
            (Point::new(obstacle.x1, y), Direction::Right),
            (Point::new(x, obstacle.y1), Direction::Down),
            (Point::new(obstacle.x0, y), Direction::Left),
        ];
        middles
            .into_iter()
            .filter(|(point, _)| !obstacles.iter().any(|other| other.contains_strictly(*point)))
            .collect()
    }

    /// The cost of the cheapest route between the sides of two obstacles,
    /// with every route allowed or the obstacle-hugging ones only.
    fn cost_between(obstacles: &[Rect], from: Rect, to: Rect, hug: bool) -> Option<f64> {
        let (exits, entries) = (side_middles(obstacles, from), side_middles(obstacles, to));
        let points: Vec<Point> = exits.iter().chain(&entries).map(|(point, _)| *point).collect();
        let grid = grid(obstacles, &points);
        let terminal = |point: Point, direction, pin| {
            grid.node_at(point.x, point.y).map(|node| Terminal { node, direction, cost: 1.0, pin })
        };
        let starts: Vec<Terminal> =
            (0..).zip(&exits).filter_map(|(pin, &(point, outward))| terminal(point, outward, pin)).collect();
        let goals: Vec<Terminal> = (0..)
            .zip(&entries)
            .filter_map(|(pin, &(point, outward))| terminal(point, outward.reversed(), pin))
            .collect();
        // The heuristic measures to the pin of every goal, so every side a
        // route may end at is a pin of its own.
        let (sources, targets) = points.split_at(exits.len());
        let query = Query {
            starts: &starts,
            goals: &goals,
            sources,
            targets,
            bend_penalty: PENALTY,
            hug,
            avoid: &[],
            margin: 0.0,
            shortcut: None,
        };
        find_route(&grid, &query, &mut SearchScratch::new()).map(|route| route.cost)
    }

    #[test]
    fn find_route_should_find_an_obstacle_hugging_route_as_cheap_as_any_route() {
        let mut random = Random(7);
        let mut compared = 0;
        for scene in 0..120 {
            let obstacles = random_obstacles(&mut random, 4 + scene % 24);
            for pair in obstacles.windows(2) {
                let (from, to) = (pair[0], pair[1]);
                let any = cost_between(&obstacles, from, to, false);
                let hugging = cost_between(&obstacles, from, to, true);
                assert_eq!(hugging, any, "scene {scene}, from {from:?} to {to:?}, among {obstacles:?}");
                compared += usize::from(any.is_some());
            }
        }
        assert!(compared > 800, "only {compared} routes compared");
    }

    #[test]
    fn find_route_should_turn_only_off_a_segment_that_hugs_an_obstacle() {
        // From the right side of one shape to the left side of another one
        // further down: of all the Z-shaped routes, the one whose middle
        // segment runs along the first shape is kept.
        let obstacles =
            [Rect { x0: 0.0, y0: 0.0, x1: 100.0, y1: 60.0 }, Rect { x0: 300.0, y0: 200.0, x1: 400.0, y1: 260.0 }];
        let (from, to) = (Point::new(100.0, 30.0), Point::new(300.0, 230.0));
        let grid = grid(&obstacles, &[from, to]);
        let terminal = |point: Point| {
            grid.node_at(point.x, point.y).map(|node| Terminal { node, direction: Direction::Right, cost: 0.0, pin: 0 })
        };
        let (starts, goals) = (Vec::from_iter(terminal(from)), Vec::from_iter(terminal(to)));
        let query = Query {
            starts: &starts,
            goals: &goals,
            sources: &[from],
            targets: &[to],
            bend_penalty: PENALTY,
            hug: true,
            avoid: &[],
            margin: 0.0,
            shortcut: None,
        };
        let found = find_route(&grid, &query, &mut SearchScratch::new());
        let columns: Vec<f64> =
            found.iter().flat_map(|route| &route.nodes).map(|node| grid.xs()[node.column as usize]).collect();
        assert_eq!(found.map(|route| route.cost), Some(400.0 + 2.0 * PENALTY));
        assert!(columns.iter().all(|&x| x == 100.0 || x == 300.0), "the route turns at {columns:?}");
        assert!(columns.contains(&100.0) && !columns.iter().any(|&x| x > 100.0 && x < 300.0));
    }

    #[test]
    fn least_bends_should_need_three_bends_to_reach_a_point_directly_behind() {
        assert_eq!(least_bends(Direction::Right, -50.0, 0.0), 3.0);
    }

    #[test]
    fn state_table_should_keep_costs_when_it_grows() {
        let mut table = StateTable::default();
        table.begin();
        let keys: Vec<u64> = (0..10_000).map(|index| index * 7_919).collect();
        for (cost, &key) in (0_u32..).zip(&keys) {
            let slot = table.slot(key);
            table.slots[slot].cost = f64::from(cost);
        }
        let kept = (0_u32..).zip(&keys).all(|(cost, &key)| {
            let slot = table.slot(key);
            table.slots[slot].cost == f64::from(cost)
        });
        assert!(kept);
    }

    #[test]
    fn state_table_should_forget_the_states_of_the_previous_search() {
        let mut table = StateTable::default();
        table.begin();
        let slot = table.slot(42);
        table.slots[slot].cost = 1.0;
        table.begin();
        let slot = table.slot(42);
        assert_eq!(table.slots[slot].cost, f64::INFINITY);
    }
}
