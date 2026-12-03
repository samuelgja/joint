import { describe, it, expect } from '@jest/globals';
import type { dia as DiaNS } from '@joint/core';
import { installDomShim, isDomShimInstalled, applySvgGeometryPolyfills } from '@joint/ssr';

describe('@joint/ssr in Node', () => {
    it('installs jsdom and renders a vanilla @joint/core diagram to real SVG', async() => {
        const doc = installDomShim({ provider: 'jsdom' });
        expect(isDomShimInstalled()).toBe(true);
        expect(doc).toBe(globalThis.document);

        const { dia, shapes } = await import('@joint/core');
        const graph = new dia.Graph({}, { cellNamespace: shapes });
        const host = document.createElement('div');
        document.body.append(host);

        const paper = new dia.Paper({
            el: host,
            model: graph,
            width: 600,
            height: 300,
            async: false,
            cellViewNamespace: shapes,
        });

        const a = new shapes.standard.Rectangle({
            position: { x: 40, y: 60 },
            size: { width: 140, height: 50 },
            attrs: { label: { text: 'Start Node' }},
        });
        const b = new shapes.standard.Rectangle({
            position: { x: 320, y: 60 },
            size: { width: 140, height: 50 },
            attrs: { label: { text: 'End Node' }},
        });
        const link = new shapes.standard.Link({
            source: { id: a.id },
            target: { id: b.id },
            labels: [{ attrs: { text: { text: 'connects' }}}],
        });
        graph.addCells([a, b, link]);

        const svgHtml = paper.svg.outerHTML;
        expect(svgHtml).toContain('<svg');
        expect(svgHtml).toContain('Start Node');
        expect(svgHtml).toContain('End Node');
        expect(svgHtml).toContain('connects');
        expect(svgHtml).toContain('translate(40,60)');
        expect(svgHtml).toContain('translate(320,60)');

        const linkView = paper.findViewByModel(link) as DiaNS.LinkView;
        expect(linkView.getConnection().length()).toBeGreaterThan(100);

        paper.remove();
        host.remove();
    });

    it('patches a happy-dom window with real SVG geometry', async() => {
        const { Window } = await import('happy-dom');
        const win = new Window() as unknown as Parameters<typeof applySvgGeometryPolyfills>[0];
        applySvgGeometryPolyfills(win);

        const svg = win.document.createElementNS('http://www.w3.org/2000/svg', 'svg') as SVGSVGElement;
        const m = svg.createSVGMatrix().translate(10, 20);
        expect(m.e).toBe(10);
        expect(m.f).toBe(20);

        const text = win.document.createElementNS('http://www.w3.org/2000/svg', 'text') as SVGTextElement;
        text.textContent = 'Happy DOM';
        expect(text.getBBox().width).toBeGreaterThan(10);
    });
});
