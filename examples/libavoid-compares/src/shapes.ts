import { dia, shapes } from '@joint/core';
import { NODE_HEIGHT, NODE_WIDTH } from './graph';

// Colours and fonts are left to `styles.css` (through the classes below), so
// that the diagram takes them from the page's tokens like everything else.

const PORT_RADIUS = 4;

function portGroup(position: 'left' | 'right', magnet: 'active' | 'passive') {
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

/** A node with one input port on its left side and one output port on its right. */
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
            out: portGroup('right', 'active')
        },
        items: [
            { id: 'in', group: 'in' },
            { id: 'out', group: 'out' }
        ]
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
