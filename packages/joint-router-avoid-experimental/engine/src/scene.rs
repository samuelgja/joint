//! What the router is told about the diagram: shapes, their pins and the
//! connectors between them, plus the per-transaction snapshot of the shapes
//! as obstacles.

use crate::geometry::{Direction, Point, Rect};
use crate::spatial::SpatialIndex;

/// A place on a shape that connectors attach to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pin {
    /// Connectors name the pins they may use by class. Several pins of a
    /// shape can share a class; the router then picks the cheapest.
    pub class_id: u32,
    /// Horizontal position as a fraction of the shape's width.
    pub x: f64,
    /// Vertical position as a fraction of the shape's height.
    pub y: f64,
    /// Bit mask of the directions a connector may leave the pin in, see
    /// [`Direction::flag`].
    pub directions: u8,
}

/// One end of a connector: a class of pins on a shape.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConnectorEnd {
    /// Id of the shape.
    pub shape: u32,
    /// Class of the pins the connector may attach to.
    pub pin_class: u32,
}

/// A shape as stored by the router.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Shape {
    pub rect: Rect,
    pub pins: Vec<Pin>,
}

/// A pin a connector end resolved to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct ResolvedPin {
    pub point: Point,
    pub directions: u8,
}

impl ResolvedPin {
    /// The directions the pin allows, in a fixed order.
    pub fn allowed(self) -> impl Iterator<Item = Direction> {
        Direction::ALL.into_iter().filter(move |direction| self.directions & direction.flag() != 0)
    }
}

/// A connector end resolved against the current shapes.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ResolvedEnd {
    /// Position of the end's shape among the obstacles.
    pub obstacle: u32,
    /// The shape itself.
    pub shape: Rect,
    /// The shape grown by the buffer distance.
    pub buffered: Rect,
    /// The pins of the requested class.
    pub pins: Vec<ResolvedPin>,
}

/// The shapes of one transaction, as buffered obstacles.
#[derive(Clone, Debug, Default)]
pub(crate) struct Obstacles {
    /// Index over the buffered rectangles.
    pub index: SpatialIndex,
    /// Shape id of every obstacle, by obstacle position.
    pub shape_ids: Vec<u32>,
    buffer: f64,
}

impl Obstacles {
    pub fn snapshot(shapes: &[Option<Shape>], buffer: f64) -> Self {
        let (mut rects, mut shape_ids) = (Vec::new(), Vec::new());
        for (id, shape) in shapes.iter().enumerate() {
            let (Some(shape), Ok(id)) = (shape, u32::try_from(id)) else { continue };
            rects.push(shape.rect.inflated(buffer));
            shape_ids.push(id);
        }
        Self { index: SpatialIndex::build(&rects), shape_ids, buffer }
    }

    /// The buffered rectangles, by obstacle position.
    pub fn rects(&self) -> &[Rect] {
        self.index.rects()
    }

    /// Position of the obstacle that the shape `id` became.
    pub fn position_of(&self, id: u32) -> Option<u32> {
        let position = self.shape_ids.binary_search(&id).ok()?;
        u32::try_from(position).ok()
    }

    /// Resolves a connector end, or `None` when its shape is gone or has no
    /// pin of the requested class.
    pub fn resolve(&self, shapes: &[Option<Shape>], end: ConnectorEnd) -> Option<ResolvedEnd> {
        let shape = shapes.get(end.shape as usize)?.as_ref()?;
        let obstacle = self.position_of(end.shape)?;
        let rect = shape.rect;
        let pins: Vec<ResolvedPin> = shape
            .pins
            .iter()
            .filter(|pin| pin.class_id == end.pin_class)
            .map(|pin| ResolvedPin {
                point: Point::new(rect.x0 + pin.x * rect.width(), rect.y0 + pin.y * rect.height()),
                directions: pin.directions,
            })
            .collect();
        (!pins.is_empty()).then(|| ResolvedEnd { obstacle, shape: rect, buffered: rect.inflated(self.buffer), pins })
    }

    /// Adds to `found` the obstacles, other than the end's own shape, whose
    /// buffered rectangle holds one of the end's pins.
    ///
    /// A connector cannot avoid an obstacle it starts or ends inside, a
    /// container around its shape for example, so such obstacles are ignored
    /// for that connector. This is what libavoid is observed to do as well.
    pub fn containing(&self, end: &ResolvedEnd, found: &mut Vec<u32>) {
        for pin in &end.pins {
            let point = pin.point;
            self.index.query(Rect { x0: point.x, y0: point.y, x1: point.x, y1: point.y }, |obstacle, rect| {
                if obstacle != end.obstacle && rect.contains_strictly(point) {
                    found.push(obstacle);
                }
            });
        }
    }
}
