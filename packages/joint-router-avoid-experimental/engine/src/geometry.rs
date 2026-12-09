//! Plain geometry shared by every stage of the router.
//!
//! Coordinates follow the screen convention used by JointJS: `x` grows to the
//! right and `y` grows downwards.

/// Two coordinates closer than this are treated as the same grid line.
pub const EPSILON: f64 = 1e-7;

/// A point in diagram coordinates.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Point {
    /// Horizontal coordinate.
    pub x: f64,
    /// Vertical coordinate.
    pub y: f64,
}

impl Point {
    /// Creates a point.
    #[must_use]
    pub const fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }

    /// Rectilinear (L1) distance to `other`.
    #[must_use]
    pub fn manhattan(self, other: Self) -> f64 {
        (self.x - other.x).abs() + (self.y - other.y).abs()
    }

    /// The same point with its axes swapped.
    #[must_use]
    pub const fn transposed(self) -> Self {
        Self { x: self.y, y: self.x }
    }
}

/// An axis-aligned rectangle given by its two corners.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    /// Left edge.
    pub x0: f64,
    /// Top edge.
    pub y0: f64,
    /// Right edge.
    pub x1: f64,
    /// Bottom edge.
    pub y1: f64,
}

impl Rect {
    /// Creates a rectangle from its top-left corner and size. A negative
    /// size is treated as zero.
    #[must_use]
    pub fn from_origin_size(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self { x0: x, y0: y, x1: x + width.max(0.0), y1: y + height.max(0.0) }
    }

    /// The rectangle grown by `distance` on every side.
    #[must_use]
    pub fn inflated(self, distance: f64) -> Self {
        Self { x0: self.x0 - distance, y0: self.y0 - distance, x1: self.x1 + distance, y1: self.y1 + distance }
    }

    /// Width of the rectangle.
    #[must_use]
    pub fn width(self) -> f64 {
        self.x1 - self.x0
    }

    /// Height of the rectangle.
    #[must_use]
    pub fn height(self) -> f64 {
        self.y1 - self.y0
    }

    /// Whether `point` lies strictly inside the rectangle (not on its border).
    #[must_use]
    pub fn contains_strictly(self, point: Point) -> bool {
        point.x > self.x0 + EPSILON
            && point.x < self.x1 - EPSILON
            && point.y > self.y0 + EPSILON
            && point.y < self.y1 - EPSILON
    }

    /// Whether the interiors of the two rectangles overlap.
    #[must_use]
    pub fn overlaps(self, other: Self) -> bool {
        self.x0 < other.x1 - EPSILON
            && other.x0 < self.x1 - EPSILON
            && self.y0 < other.y1 - EPSILON
            && other.y0 < self.y1 - EPSILON
    }

    /// Whether the axis-aligned segment `a`-`b` passes through the interior
    /// of the rectangle. Running along the border does not count.
    #[must_use]
    pub fn interior_crossed_by(self, a: Point, b: Point) -> bool {
        let (low_x, high_x) = ordered(a.x, b.x);
        let (low_y, high_y) = ordered(a.y, b.y);
        if (a.y - b.y).abs() <= EPSILON {
            a.y > self.y0 + EPSILON
                && a.y < self.y1 - EPSILON
                && low_x < self.x1 - EPSILON
                && high_x > self.x0 + EPSILON
        } else {
            a.x > self.x0 + EPSILON
                && a.x < self.x1 - EPSILON
                && low_y < self.y1 - EPSILON
                && high_y > self.y0 + EPSILON
        }
    }

    /// Whether the axis-aligned segment `a`-`b` has a point in common with
    /// the rectangle, its border included.
    #[must_use]
    pub fn is_touched_by(self, a: Point, b: Point) -> bool {
        let (low_x, high_x) = ordered(a.x, b.x);
        let (low_y, high_y) = ordered(a.y, b.y);
        low_x <= self.x1 + EPSILON
            && high_x >= self.x0 - EPSILON
            && low_y <= self.y1 + EPSILON
            && high_y >= self.y0 - EPSILON
    }

    /// The same rectangle with its axes swapped.
    #[must_use]
    pub const fn transposed(self) -> Self {
        Self { x0: self.y0, y0: self.x0, x1: self.y1, y1: self.x1 }
    }
}

/// Returns the two values in ascending order.
#[must_use]
pub fn ordered(a: f64, b: f64) -> (f64, f64) {
    if a <= b { (a, b) } else { (b, a) }
}

/// Distance between the closed intervals `[a0, a1]` and `[b0, b1]`, zero when
/// they touch or overlap.
#[must_use]
pub fn interval_gap(a0: f64, a1: f64, b0: f64, b1: f64) -> f64 {
    (b0 - a1).max(a0 - b1).max(0.0)
}

/// One of the four directions a connector segment can run in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Direction {
    /// Towards smaller `y`.
    Up = 0,
    /// Towards larger `x`.
    Right = 1,
    /// Towards larger `y`.
    Down = 2,
    /// Towards smaller `x`.
    Left = 3,
}

impl Direction {
    /// All directions, in index order.
    pub const ALL: [Self; 4] = [Self::Up, Self::Right, Self::Down, Self::Left];

    /// The direction with the given index, taken modulo four.
    #[must_use]
    pub const fn from_index(index: u8) -> Self {
        match index & 3 {
            0 => Self::Up,
            1 => Self::Right,
            2 => Self::Down,
            _ => Self::Left,
        }
    }

    /// The opposite direction.
    #[must_use]
    pub const fn reversed(self) -> Self {
        Self::from_index(self as u8 + 2)
    }

    /// Whether the direction runs along the `x` axis.
    #[must_use]
    pub const fn is_horizontal(self) -> bool {
        matches!(self, Self::Left | Self::Right)
    }

    /// The bit this direction has in a connection direction mask. The values
    /// match the `ConnDirFlag` enum of libavoid, which `@joint/router-avoid`
    /// already hands to its providers.
    #[must_use]
    pub const fn flag(self) -> u8 {
        match self {
            Self::Up => 1,
            Self::Down => 2,
            Self::Left => 4,
            Self::Right => 8,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interior_crossed_by_should_ignore_a_segment_on_the_border() {
        let rect = Rect::from_origin_size(0.0, 0.0, 10.0, 10.0);
        assert!(!rect.interior_crossed_by(Point::new(-5.0, 0.0), Point::new(15.0, 0.0)));
    }

    #[test]
    fn interior_crossed_by_should_detect_a_segment_through_the_middle() {
        let rect = Rect::from_origin_size(0.0, 0.0, 10.0, 10.0);
        assert!(rect.interior_crossed_by(Point::new(5.0, -5.0), Point::new(5.0, 15.0)));
    }

    #[test]
    fn is_touched_by_should_count_a_segment_along_the_border() {
        let rect = Rect { x0: 0.0, y0: 0.0, x1: 10.0, y1: 10.0 };
        let touched = [
            rect.is_touched_by(Point::new(-5.0, 10.0), Point::new(15.0, 10.0)),
            rect.is_touched_by(Point::new(-5.0, 11.0), Point::new(15.0, 11.0)),
        ];
        assert_eq!(touched, [true, false]);
    }

    #[test]
    fn interval_gap_should_be_zero_for_overlapping_intervals() {
        assert_eq!(interval_gap(0.0, 5.0, 3.0, 9.0), 0.0);
    }

    #[test]
    fn interval_gap_should_measure_the_space_between_intervals() {
        assert_eq!(interval_gap(0.0, 5.0, 8.0, 9.0), 3.0);
    }

    #[test]
    fn reversed_should_flip_each_direction() {
        assert_eq!(Direction::Up.reversed(), Direction::Down);
        assert_eq!(Direction::Left.reversed(), Direction::Right);
    }
}
