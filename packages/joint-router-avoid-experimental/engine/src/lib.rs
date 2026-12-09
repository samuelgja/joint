//! Obstacle-avoiding orthogonal connector routing for JointJS.
//!
//! The crate routes connectors between rectangular shapes with horizontal
//! and vertical segments only, around every other shape, and then nudges
//! apart the routes that share a stretch. It is the engine behind
//! `@joint/router-avoid-experimental` and is written from the published
//! algorithms; each module names the papers it implements.
//!
//! The stages, in the order a transaction runs them:
//!
//! 1. [`grid`]: the lines a shortest route can need and the edges obstacles
//!    block.
//! 2. [`search`]: a cheapest route per connector, by length and bends.
//! 3. [`nudge`]: side-by-side placement of overlapping routes.
//!
//! [`Router`] ties them together and keeps routes between transactions so
//! that a small change only reroutes the connectors it can affect.
//!
//! ```
//! use joint_router_avoid_experimental::{ConnectorEnd, Pin, Rect, Router, RouterOptions};
//!
//! let mut router = Router::new(RouterOptions { shape_buffer_distance: 10.0, ..RouterOptions::default() })?;
//! let center = [Pin { class_id: 1, x: 0.5, y: 0.5, directions: 15 }];
//! router.set_shape(0, Rect::from_origin_size(0.0, 0.0, 100.0, 60.0), &center)?;
//! router.set_shape(1, Rect::from_origin_size(400.0, 0.0, 100.0, 60.0), &center)?;
//! router.set_connector(0, ConnectorEnd { shape: 0, pin_class: 1 }, ConnectorEnd { shape: 1, pin_class: 1 })?;
//!
//! assert_eq!(router.process_transaction(), &[0]);
//! let route = router.route(0).ok_or("the connector was just added")?;
//! assert!(route.valid);
//! assert_eq!(route.points.len(), 2);
//! # Ok::<(), Box<dyn std::error::Error>>(())
//! ```

pub mod geometry;
pub mod grid;
pub mod nudge;
pub mod router;
pub mod scene;
pub mod search;
pub mod spatial;
#[cfg(feature = "wasm")]
pub mod wasm;

pub use geometry::{Direction, Point, Rect};
pub use router::{MAX_ID, Route, Router, RouterError, RouterOptions};
pub use scene::{ConnectorEnd, Pin};
