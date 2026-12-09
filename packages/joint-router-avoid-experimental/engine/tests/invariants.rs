//! Properties every route has to have, checked on random diagrams.

#![expect(clippy::expect_used, reason = "a broken expectation is how a test fails")]

#[path = "support/scenes.rs"]
mod scenes;

use joint_router_avoid_experimental::{ConnectorEnd, Pin, Point, Rect, Router, RouterOptions};
use scenes::{Lcg, Scene, scene};

const BUFFER: f64 = 10.0;
const TOLERANCE: f64 = 1e-6;
const CENTER: u32 = 1;
const ALL_DIRECTIONS: u8 = 15;
const SCENES: [(u32, u32); 6] = [(9, 1), (25, 2), (60, 3), (100, 42), (150, 5), (225, 6)];
const MOVES: usize = 12;

fn rect(shape: [f64; 4]) -> Rect {
    Rect::from_origin_size(shape[0], shape[1], shape[2], shape[3])
}

fn set_shape(router: &mut Router, id: u32, shape: [f64; 4]) {
    let pins = [Pin { class_id: CENTER, x: 0.5, y: 0.5, directions: ALL_DIRECTIONS }];
    router.set_shape(id, rect(shape), &pins).expect("valid shape");
}

fn routed(scene: &Scene) -> Router {
    let options =
        RouterOptions { shape_buffer_distance: BUFFER, ideal_nudging_distance: 5.0, ..RouterOptions::default() };
    let mut router = Router::new(options).expect("valid options");
    for (id, shape) in (0..).zip(&scene.shapes) {
        set_shape(&mut router, id, *shape);
    }
    for (id, &(source, target)) in (0..).zip(&scene.links) {
        let end = |shape| ConnectorEnd { shape, pin_class: CENTER };
        router.set_connector(id, end(source), end(target)).expect("valid connector");
    }
    router.process_transaction();
    router
}

/// The same diagram after a drag: one shape moved per transaction.
fn dragged(scene: &mut Scene, router: &mut Router) {
    let mut random = Lcg::new(7);
    let shape_count = u32::try_from(scene.shapes.len()).expect("a small scene");
    for _ in 0..MOVES {
        let id = random.below(shape_count);
        let shape = &mut scene.shapes[id as usize];
        shape[0] += 7.0;
        shape[1] += 3.0;
        set_shape(router, id, *shape);
        router.process_transaction();
    }
}

fn contains(rect: Rect, point: Point) -> bool {
    point.x >= rect.x0 - TOLERANCE
        && point.x <= rect.x1 + TOLERANCE
        && point.y >= rect.y0 - TOLERANCE
        && point.y <= rect.y1 + TOLERANCE
}

/// The ways the routes of the diagram break the rules, one line each.
fn violations(scene: &Scene, router: &Router) -> Vec<String> {
    let mut found = Vec::new();
    for (id, &(source, target)) in (0..).zip(&scene.links) {
        let route = router.route(id).expect("the connector exists");
        let points = &route.points;
        let mut fail = |what: &str| found.push(format!("link {id} ({source} -> {target}) {what}: {points:?}"));
        if !route.valid {
            fail("has no route");
            continue;
        }
        if points
            .windows(2)
            .any(|pair| (pair[0].x - pair[1].x).abs() > TOLERANCE && (pair[0].y - pair[1].y).abs() > TOLERANCE)
        {
            fail("has a slanted segment");
        }
        let (first, last) = (points[0], points[points.len() - 1]);
        if !contains(rect(scene.shapes[source as usize]), first) || !contains(rect(scene.shapes[target as usize]), last)
        {
            fail("does not end on its shapes");
        }
        for (shape, other) in (0..).zip(&scene.shapes) {
            let is_end = shape == source || shape == target;
            // Only the first and the last segment may run inside the shapes
            // the link is attached to; nothing may come closer than the
            // buffer to any other shape.
            let (obstacle, segments) = if is_end {
                (rect(*other), points.get(1..points.len() - 1).unwrap_or_default())
            } else {
                (rect(*other).inflated(BUFFER - TOLERANCE), points.as_slice())
            };
            if segments.windows(2).any(|pair| obstacle.interior_crossed_by(pair[0], pair[1])) {
                fail(&format!("crosses shape {shape}"));
            }
        }
    }
    found
}

#[test]
fn routes_of_random_diagrams_keep_the_rules() {
    for (shape_count, seed) in SCENES {
        let scene = scene(shape_count, 1.5, seed);
        let router = routed(&scene);

        assert_eq!(violations(&scene, &router), Vec::<String>::new(), "{shape_count} shapes, seed {seed}");
    }
}

#[test]
fn routes_keep_the_rules_while_shapes_are_dragged() {
    for (shape_count, seed) in SCENES {
        let mut scene = scene(shape_count, 1.5, seed);
        let mut router = routed(&scene);
        dragged(&mut scene, &mut router);

        assert_eq!(violations(&scene, &router), Vec::<String>::new(), "{shape_count} shapes, seed {seed}");
    }
}

#[test]
fn routing_is_deterministic() {
    let scene = scene(100, 1.5, 42);
    let (first, second) = (routed(&scene), routed(&scene));
    let all = |router: &Router| (0..).zip(&scene.links).map(|(id, _)| router.route(id).cloned()).collect::<Vec<_>>();

    assert_eq!(all(&first), all(&second));
}
