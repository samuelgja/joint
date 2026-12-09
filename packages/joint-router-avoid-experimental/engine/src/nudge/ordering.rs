//! Which of two coinciding parallel segments goes on which side.
//!
//! Two routes that share a stretch must be drawn side by side, and the order
//! decides whether they cross. The rule comes from S. Pupyrev, L. Nachmanson,
//! S. Bereg and A. E. Holroyd, "Edge Routing with Ordered Bundles", Graph
//! Drawing 2011, LNCS 7034, <https://doi.org/10.1007/978-3-642-25878-7_14>:
//! walk both routes away from the shared stretch until they part, and put
//! each route on the side it leaves to. When the routes part to the same
//! side at both ends there is no crossing; when the two ends disagree one
//! crossing cannot be avoided.

use super::Axis;
use crate::geometry::{EPSILON, Point};

/// How many shared corners the walk follows before giving up on a pair.
const MAX_SHARED_CORNERS: u32 = 16;

fn sign(value: f64) -> f64 {
    if value > EPSILON {
        1.0
    } else if value < -EPSILON {
        -1.0
    } else {
        0.0
    }
}

/// A position on a route together with the direction to walk on in.
#[derive(Clone, Copy, Debug)]
struct Walk<'a> {
    points: &'a [Point],
    corner: usize,
    forward: bool,
}

impl<'a> Walk<'a> {
    fn here(self) -> Point {
        self.points[self.corner]
    }

    /// The walk moved to the next corner, or `None` at the end of the route.
    fn onward(self) -> Option<Self> {
        let corner = if self.forward { self.corner.checked_add(1)? } else { self.corner.checked_sub(1)? };
        (corner < self.points.len()).then_some(Self { corner, ..self })
    }

    /// The side, along `axis`, the route turns to at this corner: `-1.0`
    /// towards smaller coordinates, `1.0` towards larger ones and `0.0` when
    /// the route ends here.
    fn turn(self, axis: Axis) -> f64 {
        self.onward().map_or(0.0, |next| sign(axis.position(next.here()) - axis.position(self.here())))
    }
}

/// A segment of a route: the stretch from `points[index]` to `points[index + 1]`.
#[derive(Clone, Copy, Debug)]
pub struct SegmentRef<'a> {
    /// The corners of the whole route.
    pub points: &'a [Point],
    /// Index of the segment's first corner.
    pub index: usize,
}

impl<'a> SegmentRef<'a> {
    /// The walks leaving the segment through its lower and its upper end,
    /// measured along the segment.
    fn ends(self, axis: Axis) -> (Walk<'a>, Walk<'a>) {
        let first = Walk { points: self.points, corner: self.index, forward: false };
        let second = Walk { points: self.points, corner: self.index + 1, forward: true };
        if axis.along(first.here()) <= axis.along(second.here()) { (first, second) } else { (second, first) }
    }
}

/// Order of two segments that left a shared corner together and still
/// coincide, decided where they part. `axis` is the axis they are ordered
/// along. Negative when `a` belongs on the lower side.
fn order_after_corner(a: Walk<'_>, b: Walk<'_>, axis: Axis, corners_left: u32) -> f64 {
    let (Some(a_far), Some(b_far)) = (a.onward(), b.onward()) else { return 0.0 };
    let a_reach = axis.along(a_far.here()) - axis.along(a.here());
    let b_reach = axis.along(b_far.here()) - axis.along(b.here());
    let difference = a_reach.abs() - b_reach.abs();
    if difference < -EPSILON {
        // `a` turns off first and so lies on the side it turns to.
        return a_far.turn(axis);
    }
    if difference > EPSILON {
        return -b_far.turn(axis);
    }
    let (a_turn, b_turn) = (a_far.turn(axis), b_far.turn(axis));
    if a_turn != b_turn {
        return sign(a_turn - b_turn);
    }
    if a_turn == 0.0 || corners_left == 0 {
        return 0.0;
    }
    // Both took the same corner: the outer route here is the inner one of
    // the next stretch.
    -(a_turn * sign(a_reach)) * order_after_corner(a_far, b_far, axis.other(), corners_left - 1)
}

/// Order decided at one end of the stretch two segments share. `shared_end`
/// is the coordinate, along the segments, where the stretch ends, and
/// `end_side` is `-1.0` for its lower end and `1.0` for its upper end.
fn order_at_end(a: Walk<'_>, b: Walk<'_>, axis: Axis, shared_end: f64, end_side: f64) -> f64 {
    let a_continues = (axis.along(a.here()) - shared_end).abs() > EPSILON;
    let b_continues = (axis.along(b.here()) - shared_end).abs() > EPSILON;
    match (a_continues, b_continues) {
        (true, true) => 0.0,
        // The one that turns off here lies on the side it turns to.
        (true, false) => -b.turn(axis),
        (false, true) => a.turn(axis),
        (false, false) => {
            let (a_turn, b_turn) = (a.turn(axis), b.turn(axis));
            if a_turn != b_turn {
                sign(a_turn - b_turn)
            } else if a_turn == 0.0 {
                0.0
            } else {
                -(a_turn * end_side) * order_after_corner(a, b, axis.other(), MAX_SHARED_CORNERS)
            }
        }
    }
}

/// Order of two parallel segments that coincide along `axis` and overlap.
/// Negative when `a` belongs on the lower side, positive when `b` does and
/// zero when the routes give no reason to prefer either.
#[must_use]
pub fn order(a: SegmentRef<'_>, b: SegmentRef<'_>, axis: Axis) -> f64 {
    let ((a_low, a_high), (b_low, b_high)) = (a.ends(axis), b.ends(axis));
    let shared_low = axis.along(a_low.here()).max(axis.along(b_low.here()));
    let shared_high = axis.along(a_high.here()).min(axis.along(b_high.here()));
    let low_vote = order_at_end(a_low, b_low, axis, shared_low, -1.0);
    if low_vote != 0.0 {
        // If the upper end disagrees, one crossing is unavoidable anyway.
        return low_vote;
    }
    order_at_end(a_high, b_high, axis, shared_high, 1.0)
}

/// Whether the two walks stand on the same corner and go on over the same
/// corners until both routes end.
fn runs_together_to_the_end(mut a: Walk<'_>, mut b: Walk<'_>) -> bool {
    loop {
        if a.here().manhattan(b.here()) > EPSILON {
            return false;
        }
        match (a.onward(), b.onward()) {
            (None, None) => return true,
            (Some(a_next), Some(b_next)) => (a, b) = (a_next, b_next),
            _ => return false,
        }
    }
}

/// Whether two coinciding parallel segments belong to a path their routes
/// share from a common end point: the routes start, or end, in one point and
/// run over the same corners up to these segments, which then leave their
/// last shared corner in the same direction.
#[must_use]
pub fn is_shared_from_an_end(a: SegmentRef<'_>, b: SegmentRef<'_>, axis: Axis) -> bool {
    let ((a_low, a_high), (b_low, b_high)) = (a.ends(axis), b.ends(axis));
    runs_together_to_the_end(a_low, b_low) || runs_together_to_the_end(a_high, b_high)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn points(coordinates: &[(f64, f64)]) -> Vec<Point> {
        coordinates.iter().map(|&(x, y)| Point::new(x, y)).collect()
    }

    #[test]
    fn order_should_follow_the_side_each_route_turns_to() {
        // Both run right along y = 130, then one turns up and one down.
        let up = points(&[(100.0, 130.0), (450.0, 130.0), (450.0, 30.0)]);
        let down = points(&[(100.0, 130.0), (450.0, 130.0), (450.0, 230.0)]);
        let vote = order(SegmentRef { points: &up, index: 0 }, SegmentRef { points: &down, index: 0 }, Axis::Y);
        assert_eq!(vote, -1.0);
    }

    #[test]
    fn order_should_put_the_route_that_turns_off_first_on_its_turning_side() {
        // Along y = 230 the first route comes from x = 45, the second joins
        // from above at x = 50, so the second belongs above the first.
        let longer = points(&[(45.0, 30.0), (45.0, 230.0), (450.0, 230.0)]);
        let shorter = points(&[(50.0, 30.0), (50.0, 230.0), (450.0, 230.0)]);
        let vote = order(SegmentRef { points: &longer, index: 1 }, SegmentRef { points: &shorter, index: 1 }, Axis::Y);
        assert_eq!(vote, 1.0);
    }

    #[test]
    fn order_should_nest_routes_that_share_a_corner() {
        // Both go down x = 50 and turn right; the first turns down again
        // sooner, so it is the outer route of the shared corner: left of the
        // second and below it.
        let outer = points(&[(50.0, 30.0), (50.0, 230.0), (300.0, 230.0), (300.0, 400.0)]);
        let inner = points(&[(50.0, 30.0), (50.0, 230.0), (450.0, 230.0)]);
        let vote = order(SegmentRef { points: &outer, index: 0 }, SegmentRef { points: &inner, index: 0 }, Axis::X);
        assert_eq!(vote, -1.0);
    }

    #[test]
    fn order_should_be_undecided_for_identical_routes() {
        let route = points(&[(0.0, 0.0), (0.0, 100.0), (200.0, 100.0)]);
        let segment = SegmentRef { points: &route, index: 0 };
        assert_eq!(order(segment, segment, Axis::X), 0.0);
    }

    #[test]
    fn order_should_be_antisymmetric() {
        let up = points(&[(100.0, 130.0), (450.0, 130.0), (450.0, 30.0)]);
        let down = points(&[(100.0, 130.0), (450.0, 130.0), (450.0, 230.0)]);
        let (a, b) = (SegmentRef { points: &up, index: 0 }, SegmentRef { points: &down, index: 0 });
        assert_eq!(order(a, b, Axis::Y), -order(b, a, Axis::Y));
    }
}
