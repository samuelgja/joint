'use strict';

QUnit.module('graph with app-owned cells (getCells / onChange)', function(hooks) {

    let cells, graph, onChange;

    function rect(id, x) {
        return { id, type: 'standard.Rectangle', position: { x, y: 0 }, size: { width: 10, height: 10 }};
    }

    function link(id, source, target) {
        return { id, type: 'standard.Link', source: { id: source }, target: { id: target }};
    }

    hooks.beforeEach(function() {
        cells = [rect('a', 0), rect('b', 100), link('l', 'a', 'b')];
        onChange = sinon.spy((nextCells) => { cells = nextCells; });
        graph = new joint.dia.Graph({}, {
            cellNamespace: joint.shapes,
            getCells: () => cells,
            onChange
        });
    });

    QUnit.test('the graph is populated from getCells', function(assert) {
        assert.equal(graph.getElements().length, 2);
        assert.equal(graph.getLinks().length, 1);
        assert.deepEqual(graph.getCell('b').position().toJSON(), { x: 100, y: 0 });
    });

    QUnit.test('syncing the same array does nothing', function(assert) {
        const spy = sinon.spy();
        graph.on('all', spy);
        graph.syncCells();
        assert.ok(spy.notCalled);
    });

    QUnit.test('only records with a new reference touch their cell', function(assert) {
        const changes = [];
        graph.on('change', (cell) => changes.push([cell.id, Object.keys(cell.changed)]));
        cells = [rect('a', 50), cells[1], cells[2]];
        graph.syncCells();
        assert.deepEqual(changes, [['a', ['position', 'size']]]);
        assert.deepEqual(graph.getCell('a').position().toJSON(), { x: 50, y: 0 });
        assert.equal(onChange.callCount, 0, 'the app is not notified about its own changes');
    });

    QUnit.test('a changed key is rebuilt from the defaults, not merged into the old value', function(assert) {
        cells = [Object.assign({}, cells[0], { attrs: { body: { fill: 'red' }}}), cells[1], cells[2]];
        graph.syncCells();
        assert.equal(graph.getCell('a').attr('body/fill'), 'red');
        cells = [Object.assign({}, cells[0], { attrs: { label: { text: 'A' }}}), cells[1], cells[2]];
        graph.syncCells();
        assert.equal(graph.getCell('a').attr('body/fill'), '#FFFFFF', 'back to the default');
        assert.equal(graph.getCell('a').attr('label/text'), 'A');
    });

    QUnit.test('a key missing from the new record is removed from the cell', function(assert) {
        cells = [Object.assign({}, cells[0], { custom: 1 }), cells[1], cells[2]];
        graph.syncCells();
        assert.equal(graph.getCell('a').get('custom'), 1);
        const withoutCustom = Object.assign({}, cells[0]);
        delete withoutCustom.custom;
        cells = [withoutCustom, cells[1], cells[2]];
        graph.syncCells();
        assert.notOk(graph.getCell('a').has('custom'));
    });

    QUnit.test('removing a record removes only that cell', function(assert) {
        cells = [cells[1], cells[2]];
        graph.syncCells();
        assert.notOk(graph.getCell('a'));
        assert.ok(graph.getCell('l'), 'the link the app still lists is kept');
    });

    QUnit.test('a graph edit is handed back as one new array at the end of the task', async function(assert) {
        const [recordA, recordB, recordL] = cells;
        graph.getCell('a').position(5, 5);
        assert.equal(onChange.callCount, 0, 'not synchronous outside a batch');
        await Promise.resolve();
        assert.equal(onChange.callCount, 1);
        const [nextCells, changes] = onChange.firstCall.args;
        assert.notStrictEqual(nextCells[0], recordA);
        assert.deepEqual(nextCells[0].position, { x: 5, y: 5 });
        assert.strictEqual(nextCells[1], recordB, 'untouched records keep their reference');
        assert.strictEqual(nextCells[2], recordL);
        assert.deepEqual(changes.changed, ['a']);
        const spy = sinon.spy();
        graph.on('all', spy);
        graph.syncCells();
        assert.ok(spy.notCalled, 'publishing the handed-back array is a no-op');
    });

    QUnit.test('edits in a batch produce one array when the outermost batch stops', function(assert) {
        graph.startBatch('outer');
        graph.startBatch('inner');
        for (let i = 1; i <= 100; i++) graph.getCell('a').position(i, 0);
        graph.stopBatch('inner');
        assert.equal(onChange.callCount, 0);
        graph.getCell('b').position(7, 7);
        graph.stopBatch('outer');
        assert.equal(onChange.callCount, 1, 'one hand-over for the whole batch');
        assert.deepEqual(cells[0].position, { x: 100, y: 0 });
        assert.deepEqual(cells[1].position, { x: 7, y: 7 });
    });

    QUnit.test('a pending graph edit is handed to the app before its array is read', function(assert) {
        graph.getCell('a').position(5, 5);
        // The app replaces its array in the same task, on top of the edit it
        // was just told about (the functional form of a state update).
        onChange.resetHistory();
        const publish = () => { cells = cells.map((cell) => cell.id === 'b' ? Object.assign({}, cell, { custom: 1 }) : cell); };
        graph.syncCells();
        assert.equal(onChange.callCount, 1, 'the edit is not lost');
        publish();
        graph.syncCells();
        assert.deepEqual(graph.getCell('a').position().toJSON(), { x: 5, y: 5 });
        assert.equal(graph.getCell('b').get('custom'), 1);
        assert.deepEqual(cells[0].position, { x: 5, y: 5 }, 'the app holds the edit');
    });

    QUnit.test('an edit of a cell the app passed as a model keeps the instance', async function(assert) {
        const model = new joint.shapes.standard.Rectangle({ id: 'm', position: { x: 1, y: 1 }});
        cells = [...cells, model];
        graph.syncCells();
        graph.getCell('m').position(9, 9);
        await Promise.resolve();
        const last = onChange.lastCall.args[0];
        assert.strictEqual(last[last.length - 1], model, 'the instance itself, not a copy of it');
        assert.deepEqual(onChange.lastCall.args[1].changed, ['m']);
    });

    QUnit.test('cells added and removed through the graph are handed back', function(assert) {
        graph.startBatch('edit');
        graph.addCell(new joint.shapes.standard.Rectangle({ id: 'c' }));
        graph.getCell('b').remove();
        graph.stopBatch('edit');
        assert.equal(onChange.callCount, 1);
        const ids = cells.map((cell) => cell.id);
        assert.ok(ids.includes('c'));
        assert.notOk(ids.includes('b'));
        assert.notOk(ids.includes('l'), 'the removed node took its link with it');
        const { added, removed } = onChange.firstCall.args[1];
        assert.deepEqual(added, ['c']);
        assert.deepEqual(removed.sort(), ['b', 'l']);
    });
});
