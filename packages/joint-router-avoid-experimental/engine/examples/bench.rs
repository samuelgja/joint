//! Times the engine on the diagrams of the JavaScript benchmark: a full
//! routing pass, then a drag that moves one shape per transaction.
//!
//! ```text
//! cargo run --release --example bench -- 50,100,250
//! cargo run --release --features parallel --example bench -- 50,100,250
//! ```

#[path = "../tests/support/scenes.rs"]
mod scenes;

use std::time::Instant;

use joint_router_avoid_experimental::{ConnectorEnd, Pin, Rect, Router, RouterError, RouterOptions};
use scenes::{Lcg, scene};

const DEFAULT_SIZES: &str = "25,50,100,250,500";
const LINKS_PER_SHAPE: f64 = 1.5;
const SCENE_SEED: u32 = 42;
const MOVE_SEED: u32 = 7;
const MOVES: usize = 40;
const CENTER: u32 = 1;
const ALL_DIRECTIONS: u8 = 15;

fn set_shape(router: &mut Router, id: u32, shape: [f64; 4]) -> Result<(), RouterError> {
    let pins = [Pin { class_id: CENTER, x: 0.5, y: 0.5, directions: ALL_DIRECTIONS }];
    router.set_shape(id, Rect::from_origin_size(shape[0], shape[1], shape[2], shape[3]), &pins)
}

fn milliseconds(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1e3
}

fn run(shape_count: u32) -> Result<(), RouterError> {
    let mut scene = scene(shape_count, LINKS_PER_SHAPE, SCENE_SEED);
    let options =
        RouterOptions { shape_buffer_distance: 10.0, ideal_nudging_distance: 5.0, ..RouterOptions::default() };

    let started = Instant::now();
    let mut router = Router::new(options)?;
    for (id, shape) in (0..).zip(&scene.shapes) {
        set_shape(&mut router, id, *shape)?;
    }
    for (id, &(source, target)) in (0..).zip(&scene.links) {
        let end = |shape| ConnectorEnd { shape, pin_class: CENTER };
        router.set_connector(id, end(source), end(target))?;
    }
    router.process_transaction();
    let full = milliseconds(started);
    let invalid = (0..).zip(&scene.links).filter(|&(id, _)| !router.route(id).is_some_and(|route| route.valid)).count();

    let mut random = Lcg::new(MOVE_SEED);
    let mut samples = Vec::with_capacity(MOVES);
    let mut reported = 0;
    for _ in 0..MOVES {
        let id = random.below(shape_count);
        let Some(shape) = scene.shapes.get_mut(id as usize) else { continue };
        shape[0] += 7.0;
        shape[1] += 3.0;
        let started = Instant::now();
        set_shape(&mut router, id, *shape)?;
        reported += router.process_transaction().len();
        samples.push(milliseconds(started));
    }
    samples.sort_by(f64::total_cmp);
    let median = samples.get(samples.len() / 2).copied().unwrap_or_default();
    let p95 = samples.get(samples.len() * 95 / 100).copied().unwrap_or_default();

    println!(
        "{{\"n\":{shape_count},\"links\":{},\"fullMs\":{full:.2},\"invalid\":{invalid},\"moveMedMs\":{median:.3},\"moveP95Ms\":{p95:.3},\"reportedPerMove\":{:.1}}}",
        scene.links.len(),
        reported as f64 / MOVES as f64,
    );
    Ok(())
}

fn main() -> Result<(), RouterError> {
    let sizes = std::env::args().nth(1).unwrap_or_else(|| DEFAULT_SIZES.to_owned());
    for size in sizes.split(',').filter_map(|size| size.parse().ok()) {
        run(size)?;
    }
    Ok(())
}
