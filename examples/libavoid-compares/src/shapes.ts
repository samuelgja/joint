import { dia, shapes } from '@joint/core';
import { NODE_HEIGHT, NODE_WIDTH } from './graph';

// Colours and fonts are left to `styles.css` (through the classes below), so
// that the diagram takes them from the page's tokens like everything else.

const PORT_RADIUS = 4;

function portGroup(position: 'left' | 'right' | 'top' | 'bottom', magnet: 'active' | 'passive') {
    return {
        position,
        markup: [{ tagName: 'circle', selector: 'portBody' }],
        attrs: {
            portBody: {
                r: PORT_RADIUS,
                magnet,
                class: 'demo-port'
            }
        }
    };
}

/** The largest number of ports that fits on one side of a node without the ports touching. */
export const MAX_PORTS_PER_SIDE = 4;

/** How many ports a node has on each side: inputs on the left and on top, outputs on the right and at the bottom. */
export interface PortCounts {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

/** The id of the `index`-th input port of a node: the left ones from the top, then the top ones from the left. */
export function inputPortId(index: number): string {
    return `in${index}`;
}

/** The id of the `index`-th output port of a node: the right ones from the top, then the bottom ones from the left. */
export function outputPortId(index: number): string {
    return `out${index}`;
}

/**
 * The ports of one node.
 *
 * @param counts - The number of ports on each side.
 * @returns Port items for the `ports.items` attribute of a {@link NodeShape}.
 */
export function portItems(counts: PortCounts): Array<{ id: string, group: string }> {
    const side = (count: number, group: string, idOf: (index: number) => string, first: number) => (
        Array.from({ length: count }, (_, index) => ({ id: idOf(first + index), group }))
    );
    return [
        ...side(counts.left, 'in', inputPortId, 0),
        ...side(counts.top, 'inTop', inputPortId, counts.left),
        ...side(counts.right, 'out', outputPortId, 0),
        ...side(counts.bottom, 'outBottom', outputPortId, counts.right)
    ];
}

/** A node with input ports on its left and top sides and output ports on its right and bottom ones; `portItems()` gives it its ports. */
export const NodeShape = dia.Element.define('demo.Node', {
    size: { width: NODE_WIDTH, height: NODE_HEIGHT },
    z: 2,
    attrs: {
        body: {
            width: 'calc(w)',
            height: 'calc(h)',
            rx: 6,
            ry: 6,
            class: 'demo-node-body'
        },
        label: {
            x: 'calc(0.5 * w)',
            y: 'calc(0.5 * h)',
            textAnchor: 'middle',
            textVerticalAnchor: 'middle',
            fontSize: 13,
            class: 'demo-node-label'
        }
    },
    ports: {
        groups: {
            in: portGroup('left', 'passive'),
            out: portGroup('right', 'active'),
            inTop: portGroup('top', 'passive'),
            outBottom: portGroup('bottom', 'active')
        },
        items: []
    }
}, {
    markup: [
        { tagName: 'rect', selector: 'body' },
        { tagName: 'text', selector: 'label' }
    ]
});

/** A link from an output port to an input port. */
export const LinkShape = dia.Link.define('demo.Link', {
    z: 1,
    attrs: {
        line: {
            connection: true,
            class: 'demo-link-line',
            targetMarker: {
                type: 'path',
                d: 'M 7 3 0 0 7 -3 Z',
                class: 'demo-link-marker'
            }
        }
    }
}, {
    markup: [{ tagName: 'path', selector: 'line' }]
});

export const cellNamespace = {
    ...shapes,
    demo: {
        Node: NodeShape,
        Link: LinkShape
    }
};
