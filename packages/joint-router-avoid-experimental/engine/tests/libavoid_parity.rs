//! Routes of small scenes, compared with the routes libavoid 0.4 (through
//! libavoid-js) draws for them under the configuration JointJS uses: a shape
//! buffer of 10, a nudging distance of 5, and nudging of the segments
//! connected to shapes.
//!
//! The expected routes were recorded from libavoid; none of its code is
//! involved. Two scenes, at the end, have several equally cheap routes of
//! which the two engines pick different ones; those tests record ours and
//! name libavoid's.

#![expect(clippy::expect_used, reason = "a broken expectation is how a test fails")]

use joint_router_avoid_experimental::{ConnectorEnd, Pin, Rect, Router, RouterOptions};

const UP: u8 = 1;
const DOWN: u8 = 2;
const LEFT: u8 = 4;
const RIGHT: u8 = 8;
const ALL: u8 = 15;
const CENTER: u32 = 1;
const PORT: u32 = 2;
const SECOND_PORT: u32 = 3;

/// A shape: its position and size, and its pins besides the center pin.
type Shape<'a> = (f64, f64, f64, f64, &'a [Pin]);
/// A connector: source shape and pin class, target shape and pin class.
type Link = (u32, u32, u32, u32);

const fn pin(class_id: u32, x: f64, y: f64, directions: u8) -> Pin {
    Pin { class_id, x, y, directions }
}

/// Routes the scene and prints every route the way the libavoid probe does.
fn routes(shapes: &[Shape<'_>], links: &[Link]) -> Vec<String> {
    let options =
        RouterOptions { shape_buffer_distance: 10.0, ideal_nudging_distance: 5.0, ..RouterOptions::default() };
    let mut router = Router::new(options).expect("valid options");
    for (id, &(x, y, width, height, extra)) in (0..).zip(shapes) {
        let mut pins = vec![pin(CENTER, 0.5, 0.5, ALL)];
        pins.extend_from_slice(extra);
        router.set_shape(id, Rect::from_origin_size(x, y, width, height), &pins).expect("valid shape");
    }
    for (id, &(source, source_pin, target, target_pin)) in (0..).zip(links) {
        let source = ConnectorEnd { shape: source, pin_class: source_pin };
        let target = ConnectorEnd { shape: target, pin_class: target_pin };
        router.set_connector(id, source, target).expect("valid connector");
    }
    router.process_transaction();
    (0..)
        .zip(links)
        .map(|(id, _)| {
            let route = router.route(id).expect("the connector exists");
            let points: Vec<String> =
                route.points.iter().map(|point| format!("({},{})", round(point.x), round(point.y))).collect();
            format!("valid={} {}", route.valid, points.join(" "))
        })
        .collect()
}

/// Rounds to one decimal, as the probe prints.
fn round(value: f64) -> f64 {
    let rounded = (value * 10.0).round() / 10.0;
    if rounded == 0.0 { 0.0 } else { rounded }
}

#[test]
fn z_shape_between_side_ports_has_its_middle_segment_centered() {
    let shapes: [Shape<'_>; 2] = [
        (0.0, 0.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT)]),
        (400.0, 200.0, 100.0, 60.0, &[pin(PORT, 0.0, 0.5, LEFT)]),
    ];

    assert_eq!(routes(&shapes, &[(0, PORT, 1, PORT)]), ["valid=true (100,30) (250,30) (250,230) (400,230)"]);
}

#[test]
fn center_pins_at_a_diagonal_get_one_bend() {
    let shapes: [Shape<'_>; 2] = [(0.0, 0.0, 100.0, 60.0, &[]), (400.0, 200.0, 100.0, 60.0, &[])];

    assert_eq!(routes(&shapes, &[(0, CENTER, 1, CENTER)]), ["valid=true (50,30) (50,230) (450,230)"]);
}

#[test]
fn two_links_from_one_center_pin_in_opposite_directions_stay_on_the_pin() {
    let shapes: [Shape<'_>; 3] =
        [(0.0, 100.0, 100.0, 60.0, &[]), (400.0, 0.0, 100.0, 60.0, &[]), (400.0, 200.0, 100.0, 60.0, &[])];

    assert_eq!(
        routes(&shapes, &[(0, CENTER, 1, CENTER), (0, CENTER, 2, CENTER)]),
        ["valid=true (50,130) (50,30) (450,30)", "valid=true (50,130) (50,230) (450,230)"]
    );
}

#[test]
fn duplicate_straight_links_spread_around_the_pin() {
    let shapes: [Shape<'_>; 2] = [(0.0, 0.0, 100.0, 60.0, &[]), (400.0, 0.0, 100.0, 60.0, &[])];
    let link = (0, CENTER, 1, CENTER);

    assert_eq!(
        routes(&shapes, &[link, link, link]),
        ["valid=true (50,25) (450,25)", "valid=true (50,30) (450,30)", "valid=true (50,35) (450,35)"]
    );
}

#[test]
fn duplicate_port_links_spread_around_the_port() {
    let shapes: [Shape<'_>; 2] = [
        (0.0, 0.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT)]),
        (400.0, 0.0, 100.0, 60.0, &[pin(PORT, 0.0, 0.5, LEFT)]),
    ];
    let link = (0, PORT, 1, PORT);

    assert_eq!(
        routes(&shapes, &[link, link]),
        ["valid=true (100,27.5) (400,27.5)", "valid=true (100,32.5) (400,32.5)"]
    );
}

#[test]
fn links_from_one_port_to_targets_above_and_below_leave_side_by_side() {
    let shapes: [Shape<'_>; 3] = [
        (0.0, 100.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT)]),
        (400.0, 0.0, 100.0, 60.0, &[]),
        (400.0, 200.0, 100.0, 60.0, &[]),
    ];

    assert_eq!(
        routes(&shapes, &[(0, PORT, 1, CENTER), (0, PORT, 2, CENTER)]),
        ["valid=true (100,127.5) (450,127.5) (450,30)", "valid=true (100,132.5) (450,132.5) (450,230)"]
    );
}

#[test]
fn aligned_center_pins_get_a_straight_line() {
    let shapes: [Shape<'_>; 2] = [(0.0, 0.0, 100.0, 60.0, &[]), (400.0, 0.0, 100.0, 60.0, &[])];

    assert_eq!(routes(&shapes, &[(0, CENTER, 1, CENTER)]), ["valid=true (50,30) (450,30)"]);
}

#[test]
fn walled_in_target_gets_an_invalid_straight_line() {
    let shapes: [Shape<'_>; 6] = [
        (0.0, 0.0, 100.0, 60.0, &[]),
        (400.0, 0.0, 100.0, 60.0, &[]),
        (380.0, -40.0, 140.0, 25.0, &[]),
        (380.0, 75.0, 140.0, 25.0, &[]),
        (365.0, -40.0, 25.0, 140.0, &[]),
        (510.0, -40.0, 25.0, 140.0, &[]),
    ];

    assert_eq!(routes(&shapes, &[(0, CENTER, 1, CENTER)]), ["valid=false (50,30) (450,30)"]);
}

#[test]
fn port_inside_the_buffer_of_an_obstacle_goes_straight_through_it() {
    let shapes: [Shape<'_>; 3] = [
        (0.0, 0.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT)]),
        (105.0, -20.0, 60.0, 100.0, &[]),
        (400.0, 0.0, 100.0, 60.0, &[]),
    ];

    assert_eq!(routes(&shapes, &[(0, PORT, 2, CENTER)]), ["valid=true (100,30) (450,30)"]);
}

#[test]
fn neighbors_closer_than_two_buffers_are_joined_around_the_gap() {
    let shapes: [Shape<'_>; 2] = [(0.0, 0.0, 100.0, 60.0, &[]), (115.0, 100.0, 100.0, 60.0, &[])];

    assert_eq!(routes(&shapes, &[(0, CENTER, 1, CENTER)]), ["valid=true (50,30) (50,130) (165,130)"]);
}

#[test]
fn facing_ports_closer_than_two_buffers_have_no_route() {
    let shapes: [Shape<'_>; 2] = [
        (0.0, 0.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT)]),
        (115.0, 0.0, 100.0, 60.0, &[pin(PORT, 0.0, 0.5, LEFT)]),
    ];

    assert_eq!(routes(&shapes, &[(0, PORT, 1, PORT)]), ["valid=false (50,30) (165,30)"]);
}

#[test]
fn ports_facing_away_are_joined_around_both_shapes() {
    let shapes: [Shape<'_>; 2] = [
        (0.0, 0.0, 100.0, 60.0, &[pin(PORT, 0.0, 0.5, LEFT)]),
        (115.0, 0.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT)]),
    ];

    assert_eq!(
        routes(&shapes, &[(0, PORT, 1, PORT)]),
        ["valid=true (0,30) (-10,30) (-10,70) (225,70) (225,30) (215,30)"]
    );
}

#[test]
fn overlapping_shapes_are_joined_around_the_overlap() {
    let shapes: [Shape<'_>; 2] = [(0.0, 0.0, 100.0, 60.0, &[]), (80.0, 30.0, 100.0, 60.0, &[])];

    assert_eq!(routes(&shapes, &[(0, CENTER, 1, CENTER)]), ["valid=true (50,30) (50,100) (130,100) (130,60)"]);
}

#[test]
fn route_passes_an_obstacle_next_to_its_source_on_the_shorter_side() {
    let shapes: [Shape<'_>; 3] =
        [(0.0, 0.0, 100.0, 60.0, &[]), (115.0, -20.0, 60.0, 100.0, &[]), (400.0, 0.0, 100.0, 60.0, &[])];

    assert_eq!(routes(&shapes, &[(0, CENTER, 2, CENTER)]), ["valid=true (50,30) (50,90) (450,90) (450,30)"]);
}

#[test]
fn back_to_back_ports_are_joined_around_both_shapes() {
    let shapes: [Shape<'_>; 2] = [
        (0.0, 0.0, 100.0, 60.0, &[pin(PORT, 0.0, 0.5, LEFT)]),
        (400.0, 0.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT)]),
    ];

    assert_eq!(
        routes(&shapes, &[(0, PORT, 1, PORT)]),
        ["valid=true (0,30) (-10,30) (-10,70) (510,70) (510,30) (500,30)"]
    );
}

#[test]
fn link_from_a_pin_to_itself_is_a_single_point() {
    let shapes: [Shape<'_>; 1] = [(0.0, 0.0, 100.0, 60.0, &[])];

    assert_eq!(routes(&shapes, &[(0, CENTER, 0, CENTER)]), ["valid=true (50,30)"]);
}

#[test]
fn link_between_two_ports_of_one_shape_goes_around_its_corner() {
    let shapes: [Shape<'_>; 1] =
        [(0.0, 0.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT), pin(SECOND_PORT, 0.5, 0.0, UP)])];

    assert_eq!(
        routes(&shapes, &[(0, PORT, 0, SECOND_PORT)]),
        ["valid=true (100,30) (110,30) (110,-10) (50,-10) (50,0)"]
    );
}

#[test]
fn touching_shapes_are_joined_with_one_bend() {
    let shapes: [Shape<'_>; 2] = [(0.0, 0.0, 100.0, 60.0, &[]), (100.0, 100.0, 100.0, 60.0, &[])];

    assert_eq!(routes(&shapes, &[(0, CENTER, 1, CENTER)]), ["valid=true (50,30) (50,130) (150,130)"]);
}

#[test]
fn z_shape_between_top_and_bottom_ports_is_centered_between_the_buffers() {
    let shapes: [Shape<'_>; 2] = [
        (0.0, 200.0, 100.0, 60.0, &[pin(PORT, 0.5, 0.0, UP)]),
        (300.0, 0.0, 100.0, 60.0, &[pin(PORT, 0.5, 1.0, DOWN)]),
    ];

    assert_eq!(routes(&shapes, &[(0, PORT, 1, PORT)]), ["valid=true (50,200) (50,130) (350,130) (350,60)"]);
}

#[test]
fn fan_from_one_center_pin_nests_the_links_that_leave_the_same_way() {
    let shapes: [Shape<'_>; 5] = [
        (0.0, 150.0, 100.0, 60.0, &[]),
        (400.0, 0.0, 100.0, 60.0, &[]),
        (400.0, 100.0, 100.0, 60.0, &[]),
        (400.0, 200.0, 100.0, 60.0, &[]),
        (400.0, 300.0, 100.0, 60.0, &[]),
    ];
    let links = [(0, CENTER, 1, CENTER), (0, CENTER, 2, CENTER), (0, CENTER, 3, CENTER), (0, CENTER, 4, CENTER)];

    assert_eq!(
        routes(&shapes, &links),
        [
            "valid=true (47.5,180) (47.5,30) (450,30)",
            "valid=true (52.5,180) (52.5,130) (450,130)",
            "valid=true (52.5,180) (52.5,230) (450,230)",
            "valid=true (47.5,180) (47.5,330) (450,330)",
        ]
    );
}

/// libavoid draws the second link as `(100,80) (850,80) (850,130)`, the
/// other route with one bend: it does not let the line through the outside
/// target's pin continue into the container. Both links then leave the child
/// in different directions and need no nudging.
#[test]
fn links_of_a_child_pass_through_its_container() {
    let shapes: [Shape<'_>; 4] = [
        (0.0, 0.0, 600.0, 400.0, &[]),
        (50.0, 50.0, 100.0, 60.0, &[]),
        (400.0, 250.0, 100.0, 60.0, &[]),
        (800.0, 100.0, 100.0, 60.0, &[]),
    ];

    assert_eq!(
        routes(&shapes, &[(1, CENTER, 2, CENTER), (1, CENTER, 3, CENTER)]),
        ["valid=true (97.5,80) (97.5,280) (450,280)", "valid=true (102.5,80) (102.5,130) (850,130)"]
    );
}

/// libavoid passes the shape above, `(110,-10) (-350,-10)`, which is as long.
#[test]
fn port_facing_away_from_its_target_leaves_in_its_own_direction_first() {
    let shapes: [Shape<'_>; 2] =
        [(0.0, 0.0, 100.0, 60.0, &[pin(PORT, 1.0, 0.5, RIGHT)]), (-400.0, 0.0, 100.0, 60.0, &[])];

    assert_eq!(routes(&shapes, &[(0, PORT, 1, CENTER)]), ["valid=true (100,30) (110,30) (110,70) (-350,70) (-350,30)"]);
}
