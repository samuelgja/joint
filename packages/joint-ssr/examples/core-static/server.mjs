import '@joint/ssr/install';
import http from 'node:http';
import { dia, shapes } from '@joint/core';

const PORT = Number(process.env.PORT ?? 4101);

function renderCoreDiagram() {
    const graph = new dia.Graph({}, { cellNamespace: shapes });
    const host = document.createElement('div');
    document.body.append(host);

    const paper = new dia.Paper({
        el: host,
        model: graph,
        width: 760,
        height: 300,
        async: false,
        background: { color: '#f8fafc' },
        cellViewNamespace: shapes,
    });

    const client = new shapes.standard.Rectangle({
        position: { x: 40, y: 110 },
        size: { width: 160, height: 64 },
        attrs: {
            body: { fill: '#eff6ff', stroke: '#2563eb', strokeWidth: 2, rx: 10, ry: 10 },
            label: { text: 'Browser Request', fill: '#1e3a8a', fontSize: 14, fontWeight: 600 },
        },
    });

    const server = new shapes.standard.Rectangle({
        position: { x: 300, y: 110 },
        size: { width: 180, height: 64 },
        attrs: {
            body: { fill: '#ecfdf5', stroke: '#059669', strokeWidth: 2, rx: 10, ry: 10 },
            label: { text: 'Node + @joint/ssr', fill: '#065f46', fontSize: 14, fontWeight: 600 },
        },
    });

    const svgOut = new shapes.standard.Rectangle({
        position: { x: 570, y: 110 },
        size: { width: 150, height: 64 },
        attrs: {
            body: { fill: '#fef3c7', stroke: '#d97706', strokeWidth: 2, rx: 10, ry: 10 },
            label: { text: 'Static SVG HTML', fill: '#92400e', fontSize: 14, fontWeight: 600 },
        },
    });

    const link1 = new shapes.standard.Link({
        source: { id: client.id },
        target: { id: server.id },
        attrs: { line: { stroke: '#64748b', strokeWidth: 2 } },
        labels: [
            {
                attrs: {
                    text: { text: 'GET /', fill: '#334155', fontSize: 12 },
                    rect: { fill: '#ffffff', stroke: '#cbd5e1', rx: 4, ry: 4 },
                },
            },
        ],
    });

    const link2 = new shapes.standard.Link({
        source: { id: server.id },
        target: { id: svgOut.id },
        attrs: { line: { stroke: '#64748b', strokeWidth: 2 } },
        labels: [
            {
                attrs: {
                    text: { text: 'outerHTML', fill: '#334155', fontSize: 12 },
                    rect: { fill: '#ffffff', stroke: '#cbd5e1', rx: 4, ry: 4 },
                },
            },
        ],
    });

    graph.addCells([client, server, svgOut, link1, link2]);
    const markup = paper.svg.outerHTML;
    paper.remove();
    host.remove();
    return markup;
}

const httpServer = http.createServer((_req, res) => {
    const svg = renderCoreDiagram();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Vanilla @joint/core + @joint/ssr Demo</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; }
    .demo-shell { background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 24px; max-width: 820px; }
    .demo-shell h1 { margin: 0 0 6px; font-size: 20px; }
    .demo-shell p { margin: 0 0 18px; color: #94a3b8; font-size: 14px; }
    .demo-canvas { position: relative; width: 760px; height: 300px; background: #f8fafc; border-radius: 10px; overflow: hidden; border: 1px solid #cbd5e1; }
  </style>
</head>
<body>
  <main class="demo-shell">
    <h1>Vanilla @joint/core + @joint/ssr (Zero Client JS)</h1>
    <p>Rendered completely on the server in Node via <code>@joint/ssr/install</code> and serialized with <code>paper.svg.outerHTML</code>.</p>
    <div class="demo-canvas">${svg}</div>
  </main>
</body>
</html>`);
});

httpServer.listen(PORT, () => {
    console.log(`Vanilla @joint/core SSR demo running at http://localhost:${PORT}`);
});
