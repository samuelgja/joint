//! The routing grid: the orthogonal visibility graph of the obstacles and
//! the connector ends, kept as bit sets instead of nodes and edges.
//!
//! M. Wybrow, K. Marriott and P. J. Stuckey ("Orthogonal Connector Routing",
//! Graph Drawing 2009, LNCS 5849,
//! <https://doi.org/10.1007/978-3-642-11805-0_22>) prove that a route that is
//! cheapest by length and number of bends always exists on the *interesting
//! segments*: the lines along the sides of the obstacles and through the
//! connector ends, each drawn only as far as the first obstacle in its way.
//! The crossings of those segments are the only places a route needs to
//! turn. On a diagram of shapes that are mostly close to their neighbors,
//! that is a number of crossings proportional to the number of shapes, where
//! the full grid of all lines (M. Hanan, "On Steiner's Problem with
//! Rectilinear Distance", SIAM Journal on Applied Mathematics 14(2), 1966,
//! <https://doi.org/10.1137/0114025>) has their square.
//!
//! The graph is stored implicitly, in the spirit of the connection graphs of
//! S. Q. Zheng, J. S. Lim and S. S. Iyengar ("Finding Obstacle-Avoiding
//! Shortest Paths Using Implicit Connection Graphs", IEEE TCAD 15(1), 1996,
//! <https://doi.org/10.1109/43.486276>): two coordinate arrays, one bit per
//! grid edge telling whether a segment runs along it, and one bit per
//! crossing telling whether a route can turn there. Building it is a sort
//! and a few word-sized fills per obstacle, and [`Grid::next_stop`] finds
//! the neighbor of a crossing with a scan for the next set bit.

use crate::geometry::{Direction, EPSILON, Point, Rect};

const WORD_BITS: usize = 64;

/// A dense matrix of bits stored row by row.
#[derive(Clone, Debug, Default)]
struct BitRows {
    words_per_row: usize,
    words: Vec<u64>,
}

impl BitRows {
    fn new(rows: usize, bits_per_row: usize) -> Self {
        let words_per_row = bits_per_row.div_ceil(WORD_BITS).max(1);
        Self { words_per_row, words: vec![0; rows * words_per_row] }
    }

    fn get(&self, row: usize, bit: usize) -> bool {
        let word = self.words[row * self.words_per_row + bit / WORD_BITS];
        word >> (bit % WORD_BITS) & 1 == 1
    }

    /// Sets the bits `start..end` of `row`.
    fn set_range(&mut self, row: usize, start: usize, end: usize) {
        if start >= end {
            return;
        }
        let base = row * self.words_per_row;
        let (first_word, last_word) = (start / WORD_BITS, (end - 1) / WORD_BITS);
        let first_mask = u64::MAX << (start % WORD_BITS);
        let last_mask = u64::MAX >> (WORD_BITS - 1 - (end - 1) % WORD_BITS);
        if first_word == last_word {
            self.words[base + first_word] |= first_mask & last_mask;
            return;
        }
        self.words[base + first_word] |= first_mask;
        for word in &mut self.words[base + first_word + 1..base + last_word] {
            *word = u64::MAX;
        }
        self.words[base + last_word] |= last_mask;
    }

    fn set(&mut self, row: usize, bit: usize) {
        self.words[row * self.words_per_row + bit / WORD_BITS] |= 1 << (bit % WORD_BITS);
    }

    /// The lowest set bit of `row` at or after `start`.
    fn first_set_from(&self, row: usize, start: usize) -> Option<usize> {
        let words = &self.words[row * self.words_per_row..(row + 1) * self.words_per_row];
        let first_word = start / WORD_BITS;
        let first = *words.get(first_word)? & (u64::MAX << (start % WORD_BITS));
        if first != 0 {
            return Some(first_word * WORD_BITS + first.trailing_zeros() as usize);
        }
        let later = words[first_word + 1..].iter().position(|&word| word != 0)?;
        let index = first_word + 1 + later;
        Some(index * WORD_BITS + words[index].trailing_zeros() as usize)
    }

    /// The highest set bit of `row` before `end`.
    fn last_set_before(&self, row: usize, end: usize) -> Option<usize> {
        let words = &self.words[row * self.words_per_row..(row + 1) * self.words_per_row];
        let last = end.checked_sub(1)?.min(words.len() * WORD_BITS - 1);
        let last_word = last / WORD_BITS;
        let highest = |index: usize, word: u64| index * WORD_BITS + WORD_BITS - 1 - word.leading_zeros() as usize;
        let first = words[last_word] & (u64::MAX >> (WORD_BITS - 1 - last % WORD_BITS));
        if first != 0 {
            return Some(highest(last_word, first));
        }
        let index = words[..last_word].iter().rposition(|&word| word != 0)?;
        Some(highest(index, words[index]))
    }

    /// For every word, the number of bits set in the words before it, and
    /// after the last word the number of bits set in all. With it the set
    /// bits are numbered in row order by [`BitRows::rank`].
    fn ranks(&self) -> Vec<u32> {
        let mut ranks = Vec::with_capacity(self.words.len() + 1);
        let mut count = 0_u32;
        ranks.push(count);
        for word in &self.words {
            count = count.saturating_add(word.count_ones());
            ranks.push(count);
        }
        ranks
    }

    /// The number of bits set before `bit` of `row`, counted over all rows:
    /// the number of that bit among the set ones, if it is set.
    fn rank(&self, ranks: &[u32], row: usize, bit: usize) -> usize {
        let word = row * self.words_per_row + bit / WORD_BITS;
        let below = self.words[word] & ((1 << (bit % WORD_BITS)) - 1);
        (ranks[word] + below.count_ones()) as usize
    }

    /// Replaces every row by `self | !other`.
    fn or_not(&mut self, other: &Self) {
        for (word, other) in self.words.iter_mut().zip(&other.words) {
            *word |= !other;
        }
    }
}

/// Marks the edges inside `obstacle` and returns the first and last column
/// and row it spans.
fn fill(xs: &[f64], ys: &[f64], obstacle: Rect, horizontal: &mut Lines, vertical: &mut Lines) -> [usize; 4] {
    // First line at or after each side. The sides are grid lines themselves,
    // except for an obstacle the lines were not built from.
    let column_start = xs.partition_point(|&x| x < obstacle.x0 - EPSILON);
    let column_end = xs.partition_point(|&x| x < obstacle.x1 - EPSILON);
    let row_start = ys.partition_point(|&y| y < obstacle.y0 - EPSILON);
    let row_end = ys.partition_point(|&y| y < obstacle.y1 - EPSILON);
    let first_inner_row = ys.partition_point(|&y| y <= obstacle.y0 + EPSILON);
    let first_inner_column = xs.partition_point(|&x| x <= obstacle.x0 + EPSILON);
    for row in first_inner_row..row_end {
        horizontal.solid.set_range(row, column_start, column_end);
    }
    for column in first_inner_column..column_end {
        vertical.solid.set_range(column, row_start, row_end);
    }
    [column_start, column_end, row_start, row_end]
}

/// Sorts `values` and merges those closer than [`EPSILON`], leaving the
/// coordinates of the grid lines along one axis.
pub fn sort_lines(values: &mut Vec<f64>) {
    values.sort_unstable_by(f64::total_cmp);
    let mut kept = 0;
    for index in 0..values.len() {
        if kept == 0 || values[index] - values[kept - 1] > EPSILON {
            values[kept] = values[index];
            kept += 1;
        }
    }
    values.truncate(kept);
}

/// Index of the line at `coordinate`, if there is one.
fn line_index(lines: &[f64], coordinate: f64) -> Option<usize> {
    let index = lines.partition_point(|&line| line < coordinate - EPSILON);
    (index < lines.len() && (lines[index] - coordinate).abs() <= EPSILON).then_some(index)
}

/// A node of the grid: the crossing of column `column` and row `row`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Node {
    /// Index of the vertical line.
    pub column: u32,
    /// Index of the horizontal line.
    pub row: u32,
}

/// The routing grid for one set of obstacles.
#[derive(Clone, Debug, Default)]
pub struct Grid {
    xs: Vec<f64>,
    ys: Vec<f64>,
    /// Bit `column` of row `row`: no route can run from `(column, row)` to
    /// `(column + 1, row)`, because the edge is inside an obstacle or on no
    /// segment.
    blocked_right: BitRows,
    /// Bit `row` of row `column`: the same for the edge from `(column, row)`
    /// to `(column, row + 1)`.
    blocked_down: BitRows,
    /// Bit `column` of row `row`: a route running along the row can turn or
    /// end at `(column, row)`.
    stops_in_row: BitRows,
    /// Bit `row` of row `column`: the same for a route running along the
    /// column.
    stops_in_column: BitRows,
    /// Numbers the stops of the rows, see [`BitRows::ranks`].
    row_stop_ranks: Vec<u32>,
    /// Numbers the stops of the columns.
    column_stop_ranks: Vec<u32>,
    /// By heading, one bit per crossing of every line across that heading:
    /// the crossing lies on the side of an obstacle that faces the heading.
    /// See [`Grid::is_supported`].
    supports: [BitRows; 4],
}

/// The bit sets of the lines of one direction while the grid is built.
struct Lines {
    /// Number of crossings on every line.
    crossings: usize,
    /// Edges inside an obstacle. Edge `e` joins the crossings `e` and
    /// `e + 1` of its line.
    solid: BitRows,
    /// Edges a segment runs along.
    active: BitRows,
    /// By crossing, the lines a route running across them can turn onto
    /// there.
    stops: BitRows,
}

impl Lines {
    fn new(lines: usize, crossings: usize) -> Self {
        Self {
            crossings,
            solid: BitRows::new(lines, crossings),
            active: BitRows::new(lines, crossings),
            stops: BitRows::new(crossings, lines),
        }
    }

    /// Draws the segment through the crossings `from..=to` of `line`, as far
    /// as the first edge inside an obstacle on either side.
    fn draw(&mut self, line: usize, from: usize, to: usize) {
        let Some(last) = self.crossings.checked_sub(1) else { return };
        let low = self.solid.last_set_before(line, from).map_or(0, |edge| edge + 1);
        let high = self.solid.first_set_from(line, to).map_or(last, |edge| edge.min(last));
        self.active.set_range(line, low, high);
        for crossing in low..=high {
            self.stops.set(crossing, line);
        }
    }

    /// The edges no route can run along, and the stops.
    fn finish(mut self) -> (BitRows, BitRows) {
        self.solid.or_not(&self.active);
        (self.solid, self.stops)
    }
}

impl Grid {
    /// Builds the grid over the given lines (see [`sort_lines`]), which must
    /// include the sides of every obstacle and the coordinates of every
    /// point.
    ///
    /// A segment is drawn along each side of each obstacle and through each
    /// of `points`, the places routes start and end at, in all four
    /// directions. Segments run along the borders of obstacles, so routes
    /// may hug them, but never through their interior.
    #[must_use]
    pub fn build(xs: &[f64], ys: &[f64], obstacles: &[Rect], points: impl IntoIterator<Item = Point>) -> Self {
        let mut horizontal = Lines::new(ys.len(), xs.len());
        let mut vertical = Lines::new(xs.len(), ys.len());
        let spans: Vec<[usize; 4]> =
            obstacles.iter().map(|obstacle| fill(xs, ys, *obstacle, &mut horizontal, &mut vertical)).collect();
        let across_rows = || BitRows::new(ys.len(), xs.len());
        let across_columns = || BitRows::new(xs.len(), ys.len());
        // In the order of `Direction`: up, right, down, left.
        let mut supports = [across_rows(), across_columns(), across_rows(), across_columns()];
        for [column_start, column_end, row_start, row_end] in spans {
            if column_end >= xs.len() || row_end >= ys.len() {
                continue;
            }
            supports[Direction::Up as usize].set_range(row_start, column_start, column_end + 1);
            supports[Direction::Right as usize].set_range(column_end, row_start, row_end + 1);
            supports[Direction::Down as usize].set_range(row_end, column_start, column_end + 1);
            supports[Direction::Left as usize].set_range(column_start, row_start, row_end + 1);
            horizontal.draw(row_start, column_start, column_end);
            horizontal.draw(row_end, column_start, column_end);
            vertical.draw(column_start, row_start, row_end);
            vertical.draw(column_end, row_start, row_end);
        }
        for point in points {
            let (Some(column), Some(row)) = (line_index(xs, point.x), line_index(ys, point.y)) else { continue };
            horizontal.draw(row, column, column);
            vertical.draw(column, row, row);
        }
        let (blocked_right, stops_in_column) = horizontal.finish();
        let (blocked_down, stops_in_row) = vertical.finish();
        let (row_stop_ranks, column_stop_ranks) = (stops_in_row.ranks(), stops_in_column.ranks());
        Self {
            xs: xs.to_vec(),
            ys: ys.to_vec(),
            blocked_right,
            blocked_down,
            stops_in_row,
            stops_in_column,
            row_stop_ranks,
            column_stop_ranks,
            supports,
        }
    }

    /// Whether the stretch between `from` and `to`, two nodes of one line,
    /// touches the side of an obstacle that faces `heading`, a heading
    /// across that line. For a route that came to the line with that
    /// heading it is the far side of an obstacle the route has passed,
    /// which is what makes a segment obstacle-hugging; see the `search`
    /// module.
    ///
    /// The sides of the obstacles and the nodes lie on the same lines, so a
    /// stretch touches a side exactly when a node of the stretch lies on it.
    #[must_use]
    pub fn is_supported(&self, from: Node, to: Node, heading: Direction) -> bool {
        let (line, one, other) =
            if heading.is_horizontal() { (from.column, from.row, to.row) } else { (from.row, from.column, to.column) };
        let (low, high) = (one.min(other) as usize, one.max(other) as usize);
        self.supports[heading as usize].first_set_from(line as usize, low).is_some_and(|node| node <= high)
    }

    /// The stops of the rows, or of the columns, with their numbering.
    fn stops(&self, is_horizontal: bool) -> (&BitRows, &[u32]) {
        if is_horizontal {
            (&self.stops_in_row, &self.row_stop_ranks)
        } else {
            (&self.stops_in_column, &self.column_stop_ranks)
        }
    }

    /// How many stops the horizontal, or the vertical, segments have in all.
    #[must_use]
    pub fn stop_count(&self, is_horizontal: bool) -> usize {
        self.stops(is_horizontal).1.last().map_or(0, |&count| count as usize)
    }

    /// The number of the stop at `node` among the stops of the horizontal,
    /// or the vertical, segments: below [`Grid::stop_count`], unique, and
    /// one higher for every next stop along a segment. It is what data kept
    /// per stop is indexed by. Only a stop has a number of its own; for any
    /// other crossing this is the number of the next stop.
    #[must_use]
    pub fn stop_index(&self, node: Node, is_horizontal: bool) -> usize {
        let (stops, ranks) = self.stops(is_horizontal);
        if is_horizontal {
            stops.rank(ranks, node.row as usize, node.column as usize)
        } else {
            stops.rank(ranks, node.column as usize, node.row as usize)
        }
    }

    /// Number of vertical lines.
    #[must_use]
    pub fn columns(&self) -> usize {
        self.xs.len()
    }

    /// Number of horizontal lines.
    #[must_use]
    pub fn rows(&self) -> usize {
        self.ys.len()
    }

    /// Coordinates of the vertical lines, ascending.
    #[must_use]
    pub fn xs(&self) -> &[f64] {
        &self.xs
    }

    /// Coordinates of the horizontal lines, ascending.
    #[must_use]
    pub fn ys(&self) -> &[f64] {
        &self.ys
    }

    /// The node at the given coordinates, if both lie on grid lines.
    #[must_use]
    pub fn node_at(&self, x: f64, y: f64) -> Option<Node> {
        let column = u32::try_from(line_index(&self.xs, x)?).ok()?;
        let row = u32::try_from(line_index(&self.ys, y)?).ok()?;
        Some(Node { column, row })
    }

    /// Whether no route can leave `node` in `direction`. The caller checks
    /// that the grid goes on in that direction.
    #[must_use]
    pub fn is_blocked(&self, node: Node, direction: Direction) -> bool {
        let (column, row) = (node.column as usize, node.row as usize);
        match direction {
            Direction::Right => self.blocked_right.get(row, column),
            Direction::Left => self.blocked_right.get(row, column - 1),
            Direction::Down => self.blocked_down.get(column, row),
            Direction::Up => self.blocked_down.get(column, row - 1),
        }
    }

    /// Calls `visit` with every crossing where a route can turn or end on
    /// the segment through `node`, horizontal or vertical, as far as the
    /// segment lies between the lines `first` and `last` it crosses, and
    /// with the [`Grid::stop_index`] of each, which goes up by one from a
    /// stop to the next.
    pub fn for_each_stop(
        &self,
        node: Node,
        is_horizontal: bool,
        (first, last): (u32, u32),
        mut visit: impl FnMut(Node, usize),
    ) {
        let (column, row) = (node.column as usize, node.row as usize);
        let (blocked, line, from) =
            if is_horizontal { (&self.blocked_right, row, column) } else { (&self.blocked_down, column, row) };
        let (stops, ranks) = self.stops(is_horizontal);
        let low = blocked.last_set_before(line, from).map_or(0, |edge| edge + 1).max(first as usize);
        let high = blocked.first_set_from(line, from).unwrap_or(usize::MAX).min(last as usize);
        let mut next = stops.first_set_from(line, low);
        let mut stop_index = next.map_or(0, |stop| stops.rank(ranks, line, stop));
        while let Some(stop) = next.filter(|&stop| stop <= high) {
            let Ok(index) = u32::try_from(stop) else { return };
            let stop_node = if is_horizontal {
                Node { column: index, row: node.row }
            } else {
                Node { column: node.column, row: index }
            };
            visit(stop_node, stop_index);
            stop_index += 1;
            next = stops.first_set_from(line, stop + 1);
        }
    }

    /// The nearest crossing in `direction` from `node` where a route can
    /// turn or end, if a segment leads there.
    #[must_use]
    pub fn next_stop(&self, node: Node, direction: Direction) -> Option<Node> {
        let (column, row) = (node.column as usize, node.row as usize);
        let (blocked, stops, line, from) = if direction.is_horizontal() {
            (&self.blocked_right, &self.stops_in_row, row, column)
        } else {
            (&self.blocked_down, &self.stops_in_column, column, row)
        };
        let stop = match direction {
            Direction::Right | Direction::Down => {
                let stop = stops.first_set_from(line, from + 1)?;
                // The edge `e` joins the crossings `e` and `e + 1`.
                let reach = blocked.first_set_from(line, from)?;
                (stop <= reach).then_some(stop)?
            }
            Direction::Left | Direction::Up => {
                let stop = stops.last_set_before(line, from)?;
                let reach = blocked.last_set_before(line, from).map_or(0, |edge| edge + 1);
                (stop >= reach).then_some(stop)?
            }
        };
        let stop = u32::try_from(stop).ok()?;
        Some(if direction.is_horizontal() {
            Node { column: stop, row: node.row }
        } else {
            Node { column: node.column, row: stop }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OBSTACLE: Rect = Rect { x0: 10.0, y0: 10.0, x1: 20.0, y1: 20.0 };
    const LINES: [f64; 5] = [0.0, 10.0, 15.0, 20.0, 30.0];

    /// Lines 0, 10, 15, 20, 30 on both axes and an obstacle covering 10..20.
    fn grid_with_one_obstacle() -> Grid {
        Grid::build(&LINES, &LINES, &[OBSTACLE], [])
    }

    const fn node(column: u32, row: u32) -> Node {
        Node { column, row }
    }

    #[test]
    fn sort_lines_should_merge_coordinates_closer_than_epsilon() {
        let mut lines = vec![5.0, 1.0, 5.0 + EPSILON / 2.0, 3.0];
        sort_lines(&mut lines);
        assert_eq!(lines, vec![1.0, 3.0, 5.0]);
    }

    #[test]
    fn is_blocked_should_block_an_edge_through_the_obstacle() {
        assert!(grid_with_one_obstacle().is_blocked(node(1, 2), Direction::Right));
    }

    #[test]
    fn is_blocked_should_leave_the_obstacle_border_free() {
        let grid = grid_with_one_obstacle();
        assert_eq!(
            (grid.is_blocked(node(1, 1), Direction::Right), grid.is_blocked(node(1, 1), Direction::Down)),
            (false, false)
        );
    }

    #[test]
    fn is_blocked_should_block_an_edge_on_no_segment() {
        // Nothing gives a reason to travel along the outermost lines.
        assert!(grid_with_one_obstacle().is_blocked(node(0, 0), Direction::Right));
    }

    #[test]
    fn next_stop_should_follow_a_side_past_the_obstacle_to_the_last_line() {
        // Along the top side: the line through the middle of the obstacle
        // is no place to turn, its far corner is.
        let grid = grid_with_one_obstacle();
        let stops = [grid.next_stop(node(1, 1), Direction::Right), grid.next_stop(node(3, 1), Direction::Right)];
        assert_eq!(stops, [Some(node(3, 1)), None]);
    }

    #[test]
    fn next_stop_should_not_enter_the_obstacle() {
        // A point left of the obstacle, level with its middle.
        let grid = Grid::build(&LINES, &LINES, &[OBSTACLE], [Point::new(0.0, 15.0)]);
        assert_eq!(grid.next_stop(node(0, 2), Direction::Right), Some(node(1, 2)));
        assert_eq!(grid.next_stop(node(1, 2), Direction::Right), None);
    }

    #[test]
    fn next_stop_should_be_the_same_crossing_back_and_forth() {
        let grid = Grid::build(&LINES, &LINES, &[OBSTACLE], [Point::new(0.0, 15.0), Point::new(30.0, 0.0)]);
        let from = node(1, 1);
        let there = grid.next_stop(from, Direction::Up);
        assert_eq!(there.and_then(|stop| grid.next_stop(stop, Direction::Down)), Some(from));
    }

    #[test]
    fn for_each_stop_should_list_the_crossings_of_a_segment_in_order() {
        let grid = grid_with_one_obstacle();
        let mut columns = Vec::new();
        grid.for_each_stop(node(1, 1), true, (0, 4), |stop, _| columns.push(stop.column));
        assert_eq!(columns, [1, 3]);
    }

    #[test]
    fn for_each_stop_should_number_the_stops_as_stop_index_does() {
        let grid = grid_with_one_obstacle();
        for is_horizontal in [true, false] {
            let mut numbered = Vec::new();
            grid.for_each_stop(node(1, 1), is_horizontal, (0, 4), |stop, index| numbered.push((stop, index)));
            assert!(numbered.len() > 1);
            for pair in numbered.windows(2) {
                assert_eq!(pair[1].1, pair[0].1 + 1);
            }
            for (stop, index) in numbered {
                assert_eq!(grid.stop_index(stop, is_horizontal), index);
                assert!(index < grid.stop_count(is_horizontal));
            }
        }
    }

    #[test]
    fn stop_index_should_give_every_stop_a_number_of_its_own() {
        let grid = grid_with_one_obstacle();
        for is_horizontal in [true, false] {
            let mut indices = Vec::new();
            for line in 0..5 {
                let from = if is_horizontal { node(0, line) } else { node(line, 0) };
                grid.for_each_stop(from, is_horizontal, (0, 4), |_, index| indices.push(index));
            }
            let listed = indices.len();
            indices.sort_unstable();
            indices.dedup();
            assert_eq!(indices.len(), listed);
        }
    }

    #[test]
    fn set_range_should_span_several_words() {
        let mut rows = BitRows::new(1, 200);
        rows.set_range(0, 60, 130);
        assert_eq!([rows.get(0, 59), rows.get(0, 60), rows.get(0, 129), rows.get(0, 130)], [false, true, true, false]);
    }

    #[test]
    fn first_set_from_should_find_a_bit_in_a_later_word() {
        let mut rows = BitRows::new(2, 200);
        rows.set(1, 3);
        rows.set(1, 150);
        assert_eq!(
            [rows.first_set_from(1, 3), rows.first_set_from(1, 4), rows.first_set_from(1, 151)],
            [Some(3), Some(150), None]
        );
    }

    #[test]
    fn last_set_before_should_find_a_bit_in_an_earlier_word() {
        let mut rows = BitRows::new(2, 200);
        rows.set(1, 3);
        rows.set(1, 150);
        assert_eq!(
            [rows.last_set_before(1, 151), rows.last_set_before(1, 150), rows.last_set_before(1, 3)],
            [Some(150), Some(3), None]
        );
    }

    #[test]
    fn node_at_should_find_the_crossing_of_two_lines() {
        let grid = grid_with_one_obstacle();
        assert_eq!((grid.node_at(15.0, 30.0), grid.node_at(12.0, 30.0)), (Some(node(2, 4)), None));
    }
}
