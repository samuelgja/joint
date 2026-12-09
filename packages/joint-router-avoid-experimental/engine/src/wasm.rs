//! JavaScript bindings of the [`Router`](crate::Router).
//!
//! Only plain numbers cross the boundary between JavaScript and
//! WebAssembly, and bulk data does not cross it at all. The caller asks for
//! room in this module's memory ([`JsRouter::input_buffer`]), writes shapes,
//! pins and connector ends there through a `Float64Array` view, and reads
//! the routes of a transaction through another view
//! ([`JsRouter::output_buffer`]). Nothing is serialized and nothing is
//! copied on the way.
//!
//! A view is good until the next call into the router: memory that grows,
//! or a buffer that moves, leaves an older view detached or stale. The
//! caller creates a view, uses it and drops it.
//!
//! `wasm-bindgen` generates the glue code and its TypeScript declarations.

use thiserror::Error;
use wasm_bindgen::prelude::*;

use crate::geometry::Rect;
use crate::router;
use crate::scene::{ConnectorEnd, Pin};

/// The numbers the caller wrote are not what a call expects.
#[derive(Clone, Copy, Debug, Error, PartialEq)]
enum InputError {
    /// The call reads more numbers than the input buffer holds.
    #[error("the input buffer ends before the data it is said to hold")]
    Truncated,
    /// An id, count or bit mask is negative, fractional or too large.
    #[error("{value} is not an integer from 0 to {max}")]
    NotAnInteger { value: f64, max: u32 },
}

/// Why a batch written to the input buffer could not be applied.
#[derive(Clone, Copy, Debug, Error, PartialEq)]
enum BatchError {
    #[error(transparent)]
    Input(#[from] InputError),
    #[error(transparent)]
    Router(#[from] router::RouterError),
}

/// Reads the numbers the caller wrote, front to back.
struct Reader<'a> {
    numbers: &'a [f64],
}

impl Reader<'_> {
    fn take<const LENGTH: usize>(&mut self) -> Result<[f64; LENGTH], InputError> {
        let (head, rest) = self.numbers.split_first_chunk::<LENGTH>().ok_or(InputError::Truncated)?;
        self.numbers = rest;
        Ok(*head)
    }
}

/// The integer `value` holds, when it is one from `0` to `max`.
fn integer(value: f64, max: u32) -> Result<u32, InputError> {
    if value.fract() == 0.0 && (0.0..=f64::from(max)).contains(&value) {
        // Checked just above: no fraction, and within `u32`.
        Ok(value as u32)
    } else {
        Err(InputError::NotAnInteger { value, max })
    }
}

/// Routes connectors between shapes, around the other shapes.
///
/// Shapes and connectors are named by small non-negative integers chosen by
/// the caller. Nothing is routed until `processTransaction()` runs. Call
/// `free()` when done with the router.
#[wasm_bindgen(js_name = Router)]
#[derive(Debug, Default)]
pub struct JsRouter {
    router: router::Router,
    /// What the caller wrote for the next `setShapes()` or `setConnectors()`.
    input: Vec<f64>,
    /// The routes of the last transaction.
    output: Vec<f64>,
}

#[wasm_bindgen(js_class = Router)]
impl JsRouter {
    /// Creates an empty router with the default settings.
    #[wasm_bindgen(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Replaces the settings. Every connector is rerouted by the next
    /// transaction.
    ///
    /// - `shapeBufferDistance`: distance routes keep from shapes.
    /// - `idealNudgingDistance`: distance between routes that share a
    ///   stretch, space permitting.
    /// - `segmentPenalty`: what a bend costs, in units of route length.
    /// - `nudgeOrthogonalSegmentsConnectedToShapes`: whether the segments
    ///   attached to shapes are nudged apart too, moving route ends off
    ///   their pins.
    /// - `nudgeSharedPathsWithCommonEndPoint`: whether routes sharing an end
    ///   point are nudged apart along the path they share.
    /// - `nudgeOrthogonalTouchingColinearSegments`: whether segments on one
    ///   line that only touch at their ends are nudged apart.
    ///
    /// The last three are named after the libavoid routing options they
    /// stand in for.
    ///
    /// # Errors
    ///
    /// Throws when a distance or penalty is negative or not finite.
    #[wasm_bindgen(js_name = setOptions)]
    pub fn set_options(
        &mut self,
        #[wasm_bindgen(js_name = "shapeBufferDistance")] shape_buffer_distance: f64,
        #[wasm_bindgen(js_name = "idealNudgingDistance")] ideal_nudging_distance: f64,
        #[wasm_bindgen(js_name = "segmentPenalty")] segment_penalty: f64,
        #[wasm_bindgen(js_name = "nudgeOrthogonalSegmentsConnectedToShapes")] nudge_connected_segments: bool,
        #[wasm_bindgen(js_name = "nudgeSharedPathsWithCommonEndPoint")] nudge_shared_paths: bool,
        #[wasm_bindgen(js_name = "nudgeOrthogonalTouchingColinearSegments")] nudge_touching_segments: bool,
    ) -> Result<(), JsError> {
        Ok(self.router.set_options(router::RouterOptions {
            shape_buffer_distance,
            ideal_nudging_distance,
            segment_penalty,
            nudge_connected_segments,
            nudge_shared_paths,
            nudge_touching_segments,
        })?)
    }

    /// Makes room for `length` numbers and returns where in the module's
    /// memory they go. The caller writes them through a `Float64Array` view
    /// of that place, then calls `setShapes()` or `setConnectors()`.
    #[wasm_bindgen(js_name = inputBuffer)]
    pub fn input_buffer(&mut self, length: usize) -> *mut f64 {
        self.input.clear();
        self.input.resize(length, 0.0);
        self.input.as_mut_ptr()
    }

    /// Adds, or moves, resizes and re-pins, the `count` shapes written to
    /// the input buffer, each as
    /// `id, x, y, width, height, pin count`, followed for every pin by
    /// `class id, x, y, directions`. A pin's `x` and `y` are fractions of
    /// the shape's size; `directions` is the bit mask of the directions a
    /// connector may leave the pin in: up `1`, down `2`, left `4`, right `8`.
    ///
    /// # Errors
    ///
    /// Throws when the buffer holds fewer numbers than that, an id is not
    /// an integer or too large, or a coordinate is not finite. The shapes
    /// before the faulty one are set.
    #[wasm_bindgen(js_name = setShapes)]
    pub fn set_shapes(&mut self, count: usize) -> Result<(), JsError> {
        Ok(self.read_shapes(count)?)
    }

    /// Adds, or attaches to other ends, the `count` connectors written to
    /// the input buffer, each as
    /// `id, source shape, source pin class, target shape, target pin class`.
    /// An end is a shape and the class of its pins the connector may use.
    ///
    /// # Errors
    ///
    /// Throws when the buffer holds fewer numbers than that, or an id is
    /// not an integer or too large. The connectors before the faulty one
    /// are set.
    #[wasm_bindgen(js_name = setConnectors)]
    pub fn set_connectors(&mut self, count: usize) -> Result<(), JsError> {
        Ok(self.read_connectors(count)?)
    }

    /// Moves or resizes the shape `id`, which keeps its pins. Returns
    /// whether the shape exists.
    ///
    /// # Errors
    ///
    /// Throws when a number is not finite.
    #[wasm_bindgen(js_name = moveShape)]
    pub fn move_shape(&mut self, id: u32, x: f64, y: f64, width: f64, height: f64) -> Result<bool, JsError> {
        Ok(self.router.move_shape(id, Rect::from_origin_size(x, y, width, height))?)
    }

    /// Removes the shape `id`. Returns whether it existed.
    #[wasm_bindgen(js_name = deleteShape)]
    pub fn delete_shape(&mut self, id: u32) -> bool {
        self.router.delete_shape(id)
    }

    /// Whether the shape `id` exists.
    #[wasm_bindgen(js_name = hasShape)]
    #[must_use]
    pub fn has_shape(&self, id: u32) -> bool {
        self.router.has_shape(id)
    }

    /// Removes the connector `id`. Returns whether it existed.
    #[wasm_bindgen(js_name = deleteConnector)]
    pub fn delete_connector(&mut self, id: u32) -> bool {
        self.router.delete_connector(id)
    }

    /// Whether the connector `id` exists.
    #[wasm_bindgen(js_name = hasConnector)]
    #[must_use]
    pub fn has_connector(&self, id: u32) -> bool {
        self.router.has_connector(id)
    }

    /// Removes every shape and connector.
    pub fn clear(&mut self) {
        self.router.clear();
    }

    /// Applies the changes made since the last transaction and writes the
    /// routes to redraw to the output buffer, one after another, each as
    /// `id, valid (1 or 0), point count, x0, y0, x1, y1, ...`. Returns how
    /// many numbers that is; `outputBuffer()` says where they are.
    #[wasm_bindgen(js_name = processTransaction)]
    pub fn process_transaction(&mut self) -> usize {
        self.router.process_transaction();
        self.output.clear();
        for &id in self.router.reported() {
            let Some(route) = self.router.route(id) else { continue };
            let Ok(count) = u32::try_from(route.points.len()) else { continue };
            self.output.extend([f64::from(id), f64::from(u8::from(route.valid)), f64::from(count)]);
            self.output.extend(route.points.iter().flat_map(|point| [point.x, point.y]));
        }
        self.output.len()
    }

    /// Whether routes that still stand are waiting to be checked for a
    /// better one, which the transactions that follow work off a few at a
    /// time. Call `processTransaction()` again, when there is time, for as
    /// long as this holds.
    #[wasm_bindgen(js_name = hasChecksDue)]
    #[must_use]
    pub fn has_checks_due(&self) -> bool {
        self.router.has_checks_due()
    }

    /// Where in the module's memory the routes of the last transaction
    /// are, to be read through a `Float64Array` view of the length
    /// `processTransaction()` returned.
    #[wasm_bindgen(js_name = outputBuffer)]
    #[must_use]
    pub fn output_buffer(&self) -> *const f64 {
        self.output.as_ptr()
    }
}

// What the bindings above do, apart from turning errors into JavaScript
// exceptions, which only exist on the WebAssembly target.
impl JsRouter {
    fn read_shapes(&mut self, count: usize) -> Result<(), BatchError> {
        let mut reader = Reader { numbers: &self.input };
        let mut pins = Vec::new();
        for _ in 0..count {
            let [id, x, y, width, height, pin_count] = reader.take()?;
            pins.clear();
            for _ in 0..integer(pin_count, u32::MAX)? {
                let [class_id, x, y, directions] = reader.take()?;
                let directions = integer(directions, u32::from(u8::MAX))?;
                // Checked just above: within `u8`.
                pins.push(Pin { class_id: integer(class_id, u32::MAX)?, x, y, directions: directions as u8 });
            }
            self.router.set_shape(integer(id, u32::MAX)?, Rect::from_origin_size(x, y, width, height), &pins)?;
        }
        Ok(())
    }

    fn read_connectors(&mut self, count: usize) -> Result<(), BatchError> {
        let mut reader = Reader { numbers: &self.input };
        for _ in 0..count {
            let [id, source_shape, source_pin_class, target_shape, target_pin_class] = reader.take()?;
            let source = ConnectorEnd {
                shape: integer(source_shape, u32::MAX)?,
                pin_class: integer(source_pin_class, u32::MAX)?,
            };
            let target = ConnectorEnd {
                shape: integer(target_shape, u32::MAX)?,
                pin_class: integer(target_pin_class, u32::MAX)?,
            };
            self.router.set_connector(integer(id, u32::MAX)?, source, target)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The numbers a `Float64Array` view of `length` numbers at
    /// `outputBuffer()` shows.
    fn output(router: &JsRouter, length: usize) -> &[f64] {
        &router.output[..length]
    }

    fn write(router: &mut JsRouter, numbers: &[f64]) {
        router.input_buffer(numbers.len());
        router.input.copy_from_slice(numbers);
    }

    #[test]
    fn integer_should_accept_whole_numbers_in_range_only() {
        assert_eq!(integer(0.0, 15), Ok(0));
        assert_eq!(integer(15.0, 15), Ok(15));
        assert_eq!(integer(16.0, 15), Err(InputError::NotAnInteger { value: 16.0, max: 15 }));
        assert_eq!(integer(-1.0, 15), Err(InputError::NotAnInteger { value: -1.0, max: 15 }));
        assert_eq!(integer(1.5, 15), Err(InputError::NotAnInteger { value: 1.5, max: 15 }));
        assert!(integer(f64::NAN, 15).is_err());
        assert!(integer(f64::INFINITY, u32::MAX).is_err());
    }

    #[test]
    fn reader_should_refuse_to_read_past_the_end() {
        let mut reader = Reader { numbers: &[1.0, 2.0, 3.0] };

        assert_eq!(reader.take::<2>(), Ok([1.0, 2.0]));
        assert_eq!(reader.take::<2>(), Err(InputError::Truncated));
    }

    #[test]
    fn shapes_and_connectors_written_to_the_input_are_routed_to_the_output() {
        let mut router = JsRouter::new();
        // Two shapes, each with a pin in its center open to all directions.
        write(
            &mut router,
            &[
                0.0, 0.0, 0.0, 100.0, 60.0, 1.0, 1.0, 0.5, 0.5, 15.0, 1.0, 400.0, 0.0, 100.0, 60.0, 1.0, 1.0, 0.5, 0.5,
                15.0,
            ],
        );
        assert_eq!(router.read_shapes(2), Ok(()));
        write(&mut router, &[7.0, 0.0, 1.0, 1.0, 1.0]);
        assert_eq!(router.read_connectors(1), Ok(()));

        let length = router.process_transaction();

        assert_eq!(output(&router, length), &[7.0, 1.0, 2.0, 50.0, 30.0, 450.0, 30.0]);
        assert_eq!(router.process_transaction(), 0);
    }

    #[test]
    fn shapes_before_a_faulty_one_are_set() {
        let mut router = JsRouter::new();
        write(&mut router, &[0.0, 0.0, 0.0, 100.0, 60.0, 0.0, 1.5, 0.0, 0.0, 100.0, 60.0, 0.0]);

        let fault = InputError::NotAnInteger { value: 1.5, max: u32::MAX };
        assert_eq!(router.read_shapes(2), Err(BatchError::Input(fault)));
        assert!(router.has_shape(0));
        assert!(!router.has_shape(1));
    }

    #[test]
    fn reading_more_than_was_written_fails() {
        let mut router = JsRouter::new();
        write(&mut router, &[0.0, 0.0, 0.0, 100.0, 60.0, 2.0, 1.0, 0.5, 0.5, 15.0]);

        assert_eq!(router.read_shapes(1), Err(BatchError::Input(InputError::Truncated)));

        write(&mut router, &[0.0, 0.0, 1.0, 1.0, 1.0]);
        assert_eq!(router.read_connectors(2), Err(BatchError::Input(InputError::Truncated)));
    }
}
