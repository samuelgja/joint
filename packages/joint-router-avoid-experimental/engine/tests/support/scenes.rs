//! Reproducible random diagrams for tests and benchmarks.
//!
//! The generator is the one of the JavaScript benchmark, number for number,
//! so that this engine and libavoid-js are measured on identical diagrams.

const COLUMN_SPACING: f64 = 220.0;
const ROW_SPACING: f64 = 160.0;
const SHAPE_WIDTH: f64 = 100.0;
const SHAPE_HEIGHT: f64 = 60.0;
/// Share of the links that join shapes close to each other, as most links of
/// a real diagram do. The rest join any two shapes.
const LOCAL_LINK_SHARE: f64 = 0.8;

/// The linear congruential generator of "Numerical Recipes", which gives the
/// same numbers in JavaScript's 32-bit integer arithmetic.
pub struct Lcg(u32);

impl Lcg {
    pub const fn new(seed: u32) -> Self {
        Self(seed)
    }

    /// The next number in `0.0..1.0`.
    pub fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        f64::from(self.0) / 4_294_967_296.0
    }

    /// The next integer in `0..below`.
    pub fn below(&mut self, below: u32) -> u32 {
        (self.next() * f64::from(below)).floor() as u32
    }
}

/// A diagram: shapes as `[x, y, width, height]` and links as pairs of shape
/// indices.
pub struct Scene {
    pub shapes: Vec<[f64; 4]>,
    pub links: Vec<(u32, u32)>,
}

/// Shapes on a jittered grid, with about `links_per_shape` links each.
pub fn scene(shape_count: u32, links_per_shape: f64, seed: u32) -> Scene {
    let mut random = Lcg::new(seed);
    let columns = f64::from(shape_count).sqrt().ceil() as u32;
    let shapes = (0..shape_count)
        .map(|index| {
            let jitter_x = f64::from(random.below(60)) - 30.0;
            let jitter_y = f64::from(random.below(40)) - 20.0;
            let x = f64::from(index % columns) * COLUMN_SPACING + jitter_x;
            let y = f64::from(index / columns) * ROW_SPACING + jitter_y;
            [x, y, SHAPE_WIDTH, SHAPE_HEIGHT]
        })
        .collect();

    let mut links = Vec::new();
    let attempts = (f64::from(shape_count) * links_per_shape).ceil() as u32;
    for _ in 0..attempts {
        let source = i64::from(random.below(shape_count));
        let target = if random.next() < LOCAL_LINK_SHARE {
            let along = i64::from(random.below(7)) - 3;
            let across = i64::from(random.below(3)) - 1;
            source + along + across * i64::from(columns)
        } else {
            i64::from(random.below(shape_count))
        };
        let target = target.clamp(0, i64::from(shape_count) - 1);
        if source != target {
            links.push((source as u32, target as u32));
        }
    }
    Scene { shapes, links }
}
