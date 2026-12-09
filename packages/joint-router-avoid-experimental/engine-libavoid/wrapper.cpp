// libavoid behind the interface of the Rust engine (`engine/src/wasm.rs`).
//
// Only plain numbers cross the boundary between JavaScript and WebAssembly,
// and bulk data does not cross it at all. The caller asks for room in this
// module's memory (`router_input_buffer`), writes shapes, pins and connector
// ends there through a `Float64Array` view, and reads the routes of a
// transaction through another view (`router_output_buffer`). The layout of
// those numbers is the one documented in `engine/src/wasm.rs`.
//
// A view is good until the next call into the module: memory that grows, or
// a buffer that moves, leaves an older view detached or stale.
//
// The wrapper keeps the diagram as the caller described it, by id, and
// brings libavoid up to date with it at the start of a transaction. That
// gives the caller the Rust engine's contract where libavoid's own differs:
// a shape may be deleted before the transaction it was added in has run, a
// connector outlives a shape it is attached to (without a route), and every
// connector that was set again, or attached to a shape that was, is reported
// whether or not its route changed.
//
// This file only calls libavoid's public API. Built by
// `scripts/build-libavoid.mjs`.

#include <libavoid/libavoid.h>

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <vector>

#include <emscripten/emscripten.h>

namespace {

// What a call that can refuse its input returns. `LibavoidEngineRouter.mts`
// holds the same numbers and turns all but `Accepted` into an exception.
enum Status : int32_t {
    Accepted = 0,
    // The call reads more numbers than the input buffer holds.
    Truncated = 1,
    // An id, count or bit mask is negative, fractional or too large.
    NotAnInteger = 2,
    // A coordinate, size or pin position is infinite or not a number.
    NotFinite = 3,
    // An option is negative, infinite or not a number.
    InvalidOption = 4,
    // A pin class id is outside the range libavoid has for them.
    InvalidPinClass = 5,
};

// The largest shape or connector id: ids index dense tables. The limit of
// the Rust engine.
const uint32_t MAX_ID = (1u << 24) - 1;
// libavoid keeps the values above for its own use (`connectionpin.h`).
const uint32_t MAX_PIN_CLASS = Avoid::CONNECTIONPIN_CENTRE - 1;
const uint32_t MAX_DIRECTIONS = Avoid::ConnDirAll;

const size_t SHAPE_LENGTH = 6;
const size_t PIN_LENGTH = 4;
const size_t CONNECTOR_LENGTH = 5;

struct Options {
    // The defaults of `@joint/router-avoid`.
    double shapeBufferDistance = 10;
    double idealNudgingDistance = 5;
    double segmentPenalty = 10;
    bool nudgeOrthogonalSegmentsConnectedToShapes = true;
    bool nudgeSharedPathsWithCommonEndPoint = true;
    bool nudgeOrthogonalTouchingColinearSegments = false;
};

struct Pin {
    uint32_t classId;
    // Fractions of the shape's size.
    double x;
    double y;
    uint32_t directions;
};

struct Shape {
    bool exists = false;
    double x = 0;
    double y = 0;
    double width = 0;
    double height = 0;
    std::vector<Pin> pins;
    // Set, moved or deleted since the last transaction.
    bool isChanged = false;
    // Its pins were replaced: libavoid gets a new shape for it.
    bool isRebuildDue = false;
    // libavoid's shape, as of the last transaction. Owned by the router.
    Avoid::ShapeRef* ref = nullptr;

    bool hasPinClass(uint32_t classId) const {
        for (const Pin& pin : pins) {
            if (pin.classId == classId) return true;
        }
        return false;
    }

    Avoid::Rectangle rectangle() const {
        return Avoid::Rectangle(Avoid::Point(x, y), Avoid::Point(x + width, y + height));
    }
};

struct ConnectorEnd {
    uint32_t shape = 0;
    uint32_t pinClass = 0;

    bool operator==(const ConnectorEnd& other) const {
        return shape == other.shape && pinClass == other.pinClass;
    }
};

struct Connector {
    bool exists = false;
    ConnectorEnd source;
    ConnectorEnd target;
    // Set again since the last transaction, which then reports it.
    bool isReportDue = false;
    // libavoid's connector has to be given the ends above.
    bool isAttachDue = false;
    // libavoid called back about it during the running transaction.
    bool isRerouted = false;
    // libavoid's connector, while both ends resolve. Owned by the router.
    Avoid::ConnRef* ref = nullptr;
};

// The callback libavoid runs for a connector it gave a new route. Connectors
// live in a deque, so the address handed to libavoid stays good.
void markRerouted(void* connector) {
    static_cast<Connector*>(connector)->isRerouted = true;
}

// Reads the numbers the caller wrote, front to back.
struct Reader {
    const double* next;
    size_t left;

    // The next `length` numbers, or null when fewer are left.
    const double* take(size_t length) {
        if (left < length) return nullptr;
        const double* numbers = next;
        next += length;
        left -= length;
        return numbers;
    }
};

// Whether `value` is an integer from `min` to `max`, which `integer` then holds.
bool toInteger(double value, uint32_t min, uint32_t max, uint32_t& integer) {
    if (!(value >= min && value <= max) || std::floor(value) != value) return false;
    integer = static_cast<uint32_t>(value);
    return true;
}

bool isOptionValid(double value) {
    return std::isfinite(value) && value >= 0;
}

struct Router {
    Options options;
    // Shapes and connectors by id.
    std::vector<Shape> shapes;
    std::deque<Connector> connectors;
    // What the caller wrote for the next `router_set_shapes()` or
    // `router_set_connectors()`.
    std::vector<double> input;
    // The routes of the last transaction.
    std::vector<double> output;
    // Set when the options changed, which outdates every route.
    bool isEverythingOutdated = false;
    // libavoid's router. Created by the transaction that first needs it.
    Avoid::Router* backend = nullptr;

    ~Router() {
        // Frees every shape, pin and connector it was given.
        delete backend;
    }

    // Has the next transaction start from a new libavoid router.
    void dropBackend() {
        delete backend;
        backend = nullptr;
        for (Shape& shape : shapes) shape.ref = nullptr;
        for (Connector& connector : connectors) connector.ref = nullptr;
    }

    Status setOptions(const Options& newOptions) {
        if (!isOptionValid(newOptions.shapeBufferDistance) || !isOptionValid(newOptions.idealNudgingDistance)
            || !isOptionValid(newOptions.segmentPenalty)) {
            return InvalidOption;
        }
        options = newOptions;
        // libavoid does not reroute for a changed setting. A new router does.
        dropBackend();
        isEverythingOutdated = true;
        return Accepted;
    }

    void createBackend() {
        // Set up as `MainThreadProvider` of `@joint/router-avoid` sets it up.
        backend = new Avoid::Router(Avoid::OrthogonalRouting);
        backend->setRoutingParameter(Avoid::idealNudgingDistance, options.idealNudgingDistance);
        backend->setRoutingParameter(Avoid::shapeBufferDistance, options.shapeBufferDistance);
        backend->setRoutingParameter(Avoid::segmentPenalty, options.segmentPenalty);
        backend->setRoutingOption(Avoid::nudgeOrthogonalTouchingColinearSegments, options.nudgeOrthogonalTouchingColinearSegments);
        backend->setRoutingOption(Avoid::performUnifyingNudgingPreprocessingStep, true);
        backend->setRoutingOption(Avoid::nudgeSharedPathsWithCommonEndPoint, options.nudgeSharedPathsWithCommonEndPoint);
        backend->setRoutingOption(Avoid::nudgeOrthogonalSegmentsConnectedToShapes, options.nudgeOrthogonalSegmentsConnectedToShapes);
    }

    Shape* findShape(uint32_t id) {
        return id < shapes.size() && shapes[id].exists ? &shapes[id] : nullptr;
    }

    Status setShapes(size_t count) {
        Reader reader{ input.data(), input.size() };
        std::vector<Pin> pins;
        for (size_t index = 0; index < count; index++) {
            const double* numbers = reader.take(SHAPE_LENGTH);
            if (!numbers) return Truncated;
            uint32_t id;
            uint32_t pinCount;
            if (!toInteger(numbers[0], 0, MAX_ID, id) || !toInteger(numbers[5], 0, UINT32_MAX, pinCount)) return NotAnInteger;

            pins.clear();
            for (uint32_t pinIndex = 0; pinIndex < pinCount; pinIndex++) {
                const double* pinNumbers = reader.take(PIN_LENGTH);
                if (!pinNumbers) return Truncated;
                Pin pin;
                pin.x = pinNumbers[1];
                pin.y = pinNumbers[2];
                if (!toInteger(pinNumbers[0], 1, MAX_PIN_CLASS, pin.classId)) return InvalidPinClass;
                if (!toInteger(pinNumbers[3], 0, MAX_DIRECTIONS, pin.directions)) return NotAnInteger;
                if (!std::isfinite(pin.x) || !std::isfinite(pin.y)) return NotFinite;
                pins.push_back(pin);
            }

            if (shapes.size() <= id) shapes.resize(static_cast<size_t>(id) + 1);
            Shape& shape = shapes[id];
            if (!place(shape, numbers[1], numbers[2], numbers[3], numbers[4])) return NotFinite;
            shape.exists = true;
            shape.pins = pins;
            shape.isRebuildDue = true;
        }
        return Accepted;
    }

    // Gives `shape` the rectangle and notes the change. Refuses, and leaves
    // the shape as it was, when a number is not finite.
    bool place(Shape& shape, double x, double y, double width, double height) {
        if (!std::isfinite(x) || !std::isfinite(y) || !std::isfinite(width) || !std::isfinite(height)) return false;
        // A negative size names the rectangle from its other corner.
        shape.x = width < 0 ? x + width : x;
        shape.y = height < 0 ? y + height : y;
        shape.width = std::fabs(width);
        shape.height = std::fabs(height);
        shape.isChanged = true;
        return true;
    }

    Status setConnectors(size_t count) {
        Reader reader{ input.data(), input.size() };
        for (size_t index = 0; index < count; index++) {
            const double* numbers = reader.take(CONNECTOR_LENGTH);
            if (!numbers) return Truncated;
            uint32_t id;
            ConnectorEnd source;
            ConnectorEnd target;
            if (!toInteger(numbers[0], 0, MAX_ID, id)
                || !toInteger(numbers[1], 0, MAX_ID, source.shape) || !toInteger(numbers[2], 0, UINT32_MAX, source.pinClass)
                || !toInteger(numbers[3], 0, MAX_ID, target.shape) || !toInteger(numbers[4], 0, UINT32_MAX, target.pinClass)) {
                return NotAnInteger;
            }

            if (connectors.size() <= id) connectors.resize(static_cast<size_t>(id) + 1);
            Connector& connector = connectors[id];
            const bool isAttached = connector.exists && connector.source == source && connector.target == target;
            connector.exists = true;
            connector.source = source;
            connector.target = target;
            connector.isReportDue = true;
            if (!isAttached) connector.isAttachDue = true;
        }
        return Accepted;
    }

    bool deleteConnector(uint32_t id) {
        if (id >= connectors.size() || !connectors[id].exists) return false;
        Connector& connector = connectors[id];
        // It has been through a transaction if libavoid knows it, so
        // libavoid may be told right away.
        if (connector.ref) backend->deleteConnector(connector.ref);
        connector = Connector();
        return true;
    }

    void clear() {
        dropBackend();
        shapes.clear();
        connectors.clear();
    }

    // The shape a connector end is attached to, when the shape exists and
    // has a pin of the end's class.
    Shape* resolve(const ConnectorEnd& end) {
        Shape* shape = findShape(end.shape);
        return shape && shape->hasPinClass(end.pinClass) ? shape : nullptr;
    }

    // Brings libavoid's diagram up to date with the caller's: connectors
    // that go, shapes that go, shapes that come or move, connectors that
    // come or change ends.
    void updateBackend() {
        if (!backend) createBackend();

        for (Connector& connector : connectors) {
            if (!connector.ref) continue;
            Shape* source = resolve(connector.source);
            Shape* target = resolve(connector.target);
            if (source && target && !source->isRebuildDue && !target->isRebuildDue) continue;
            backend->deleteConnector(connector.ref);
            connector.ref = nullptr;
        }

        for (Shape& shape : shapes) {
            if (shape.ref && (!shape.exists || shape.isRebuildDue)) {
                backend->deleteShape(shape.ref);
                shape.ref = nullptr;
            }
            if (!shape.exists) continue;
            Avoid::Rectangle rectangle = shape.rectangle();
            if (shape.ref) {
                if (shape.isChanged) backend->moveShape(shape.ref, rectangle);
                continue;
            }
            shape.ref = new Avoid::ShapeRef(backend, rectangle);
            for (const Pin& pin : shape.pins) {
                // Owned by the shape. Proportional to its size, on its border.
                Avoid::ShapeConnectionPin* pinRef = new Avoid::ShapeConnectionPin(shape.ref, pin.classId, pin.x, pin.y, true, 0, pin.directions);
                pinRef->setExclusive(false);
            }
        }

        for (Connector& connector : connectors) {
            if (!connector.exists) continue;
            Shape* source = resolve(connector.source);
            Shape* target = resolve(connector.target);
            if (!source || !target) continue;
            if (!connector.ref) {
                connector.ref = new Avoid::ConnRef(backend);
                connector.ref->setCallback(markRerouted, &connector);
                connector.isAttachDue = true;
            }
            if (connector.isAttachDue) {
                connector.ref->setEndpoints(
                    Avoid::ConnEnd(source->ref, connector.source.pinClass),
                    Avoid::ConnEnd(target->ref, connector.target.pinClass)
                );
            }
        }
    }

    bool isShapeChanged(uint32_t id) const {
        return id < shapes.size() && shapes[id].isChanged;
    }

    size_t processTransaction() {
        updateBackend();
        backend->processTransaction();

        output.clear();
        for (size_t id = 0; id < connectors.size(); id++) {
            Connector& connector = connectors[id];
            if (!connector.exists) continue;
            const bool isReported = connector.isReportDue || connector.isRerouted || isEverythingOutdated
                || isShapeChanged(connector.source.shape) || isShapeChanged(connector.target.shape);
            connector.isReportDue = false;
            connector.isAttachDue = false;
            connector.isRerouted = false;
            if (!isReported) continue;

            output.push_back(static_cast<double>(id));
            if (!connector.ref) {
                // An end does not resolve: no route.
                output.push_back(0);
                output.push_back(0);
                continue;
            }
            const Avoid::PolyLine& route = connector.ref->displayRoute();
            output.push_back(connector.ref->hasValidRoute() ? 1 : 0);
            output.push_back(static_cast<double>(route.size()));
            for (size_t index = 0; index < route.size(); index++) {
                const Avoid::Point& point = route.at(index);
                output.push_back(point.x);
                output.push_back(point.y);
            }
        }

        for (Shape& shape : shapes) {
            shape.isChanged = false;
            shape.isRebuildDue = false;
        }
        isEverythingOutdated = false;
        return output.size();
    }
};

}  // namespace

extern "C" {

// Creates an empty router with the default settings. Free it with
// `router_free()`.
EMSCRIPTEN_KEEPALIVE Router* router_new() {
    return new Router();
}

EMSCRIPTEN_KEEPALIVE void router_free(Router* router) {
    delete router;
}

// Replaces the settings. Every connector is rerouted by the next
// transaction. The options are the libavoid routing parameters and options
// of the same names.
EMSCRIPTEN_KEEPALIVE int32_t router_set_options(
    Router* router,
    double shapeBufferDistance,
    double idealNudgingDistance,
    double segmentPenalty,
    int32_t nudgeOrthogonalSegmentsConnectedToShapes,
    int32_t nudgeSharedPathsWithCommonEndPoint,
    int32_t nudgeOrthogonalTouchingColinearSegments
) {
    Options options;
    options.shapeBufferDistance = shapeBufferDistance;
    options.idealNudgingDistance = idealNudgingDistance;
    options.segmentPenalty = segmentPenalty;
    options.nudgeOrthogonalSegmentsConnectedToShapes = nudgeOrthogonalSegmentsConnectedToShapes != 0;
    options.nudgeSharedPathsWithCommonEndPoint = nudgeSharedPathsWithCommonEndPoint != 0;
    options.nudgeOrthogonalTouchingColinearSegments = nudgeOrthogonalTouchingColinearSegments != 0;
    return router->setOptions(options);
}

// Makes room for `length` numbers and returns where in the module's memory
// they go.
EMSCRIPTEN_KEEPALIVE double* router_input_buffer(Router* router, uint32_t length) {
    router->input.assign(length, 0);
    return router->input.data();
}

// Adds, or moves, resizes and re-pins, the `count` shapes written to the
// input buffer. The shapes before a faulty one are set.
EMSCRIPTEN_KEEPALIVE int32_t router_set_shapes(Router* router, uint32_t count) {
    return router->setShapes(count);
}

// Adds, or attaches to other ends, the `count` connectors written to the
// input buffer. The connectors before a faulty one are set.
EMSCRIPTEN_KEEPALIVE int32_t router_set_connectors(Router* router, uint32_t count) {
    return router->setConnectors(count);
}

// Moves or resizes the shape `id`, which keeps its pins. Returns 1 when the
// shape exists, 0 when it does not, and -1 when a number is not finite.
EMSCRIPTEN_KEEPALIVE int32_t router_move_shape(Router* router, uint32_t id, double x, double y, double width, double height) {
    Shape* shape = router->findShape(id);
    if (!shape) return 0;
    return router->place(*shape, x, y, width, height) ? 1 : -1;
}

// Removes the shape `id`. Connectors attached to it stay, without a route,
// until the shape is set again. Returns whether it existed.
EMSCRIPTEN_KEEPALIVE int32_t router_delete_shape(Router* router, uint32_t id) {
    Shape* shape = router->findShape(id);
    if (!shape) return 0;
    shape->exists = false;
    shape->pins.clear();
    shape->isChanged = true;
    return 1;
}

// Removes the connector `id`. Returns whether it existed.
EMSCRIPTEN_KEEPALIVE int32_t router_delete_connector(Router* router, uint32_t id) {
    return router->deleteConnector(id) ? 1 : 0;
}

// Removes every shape and connector.
EMSCRIPTEN_KEEPALIVE void router_clear(Router* router) {
    router->clear();
}

// Applies the changes made since the last transaction and writes the routes
// to redraw to the output buffer, in the order of their ids, each as
// `id, valid (1 or 0), point count, x0, y0, x1, y1, ...`. Returns how many
// numbers that is.
EMSCRIPTEN_KEEPALIVE uint32_t router_process_transaction(Router* router) {
    return static_cast<uint32_t>(router->processTransaction());
}

// Where in the module's memory the routes of the last transaction are.
EMSCRIPTEN_KEEPALIVE const double* router_output_buffer(Router* router) {
    return router->output.data();
}

}  // extern "C"
