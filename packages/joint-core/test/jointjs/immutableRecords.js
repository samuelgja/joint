'use strict';

QUnit.module('immutable cell records', function() {

    QUnit.module('mvc.Model.set', function() {

        QUnit.test('a new but equal object is a change', function(assert) {
            const model = new joint.mvc.Model({ position: { x: 1, y: 2 }});
            let changeCount = 0;
            model.on('change:position', () => changeCount++);
            model.set('position', { x: 1, y: 2 });
            assert.equal(changeCount, 1);
        });

        QUnit.test('the same reference is not a change', function(assert) {
            const position = { x: 1, y: 2 };
            const model = new joint.mvc.Model({ position });
            let changeCount = 0;
            model.on('change', () => changeCount++);
            model.set('position', position);
            model.set({ position });
            assert.equal(changeCount, 0);
        });

        QUnit.test('every change creates a new attributes record and keeps the previous one intact', function(assert) {
            const model = new joint.mvc.Model({ a: 1, b: { c: 2 }});
            const before = model.attributes;
            model.set('a', 5);
            assert.notStrictEqual(model.attributes, before);
            assert.equal(before.a, 1);
            assert.strictEqual(model.attributes.b, before.b, 'untouched values are shared');
            assert.strictEqual(model.previousAttributes().a, 1);
            assert.strictEqual(model.previous('a'), 1);
        });

        QUnit.test('a set without changes keeps the attributes record', function(assert) {
            const model = new joint.mvc.Model({ a: 1 });
            const before = model.attributes;
            model.set('a', 1);
            assert.strictEqual(model.attributes, before);
        });

        QUnit.test('a single-key set accepts an updater', function(assert) {
            const model = new joint.mvc.Model({ count: 1 });
            model.set('count', (count) => count + 1);
            assert.equal(model.get('count'), 2);
        });

        QUnit.test('the object form stores functions as values', function(assert) {
            const fn = () => 'value';
            const model = new joint.mvc.Model();
            model.set({ fn });
            assert.strictEqual(model.get('fn'), fn);
            model.set('other', () => fn);
            assert.strictEqual(model.get('other'), fn, 'an updater can return a function value');
        });
    });

    QUnit.module('dia.Cell', function() {

        QUnit.test('prop(path) copies only the path and shares other branches', function(assert) {
            const el = new joint.shapes.standard.Rectangle();
            const attrs = el.get('attrs');
            el.attr('body/fill', 'red');
            const nextAttrs = el.get('attrs');
            assert.notStrictEqual(nextAttrs, attrs);
            assert.notStrictEqual(nextAttrs.body, attrs.body);
            assert.strictEqual(nextAttrs.label, attrs.label, 'untouched branch is shared');
            assert.strictEqual(nextAttrs.body.stroke, attrs.body.stroke);
            assert.equal(nextAttrs.body.fill, 'red');
        });

        QUnit.test('prop(path) with the same value is not a change', function(assert) {
            const el = new joint.shapes.standard.Rectangle({ attrs: { body: { fill: 'red' }}});
            let changeCount = 0;
            el.on('change', () => changeCount++);
            el.attr('body/fill', 'red');
            assert.equal(changeCount, 0);
        });

        QUnit.test('prop(path) accepts an updater', function(assert) {
            const el = new joint.shapes.standard.Rectangle({ position: { x: 10, y: 0 }});
            el.prop('position/x', (x) => x + 5);
            assert.equal(el.get('position').x, 15);
            el.attr('body/fill', (fill) => fill === 'red' ? 'blue' : 'red');
            assert.equal(el.attr('body/fill'), 'red');
        });

        QUnit.test('prop(path) merges objects into the existing value', function(assert) {
            const el = new joint.shapes.standard.Rectangle();
            el.attr('body', { fill: 'red' });
            assert.equal(el.attr('body/fill'), 'red');
            assert.ok(el.attr('body/stroke'), 'existing keys are kept');
            el.attr('body', { fill: 'blue' }, { rewrite: true });
            assert.deepEqual(el.attr('body'), { fill: 'blue' });
        });

        QUnit.test('removeProp copies only the path', function(assert) {
            const el = new joint.shapes.standard.Rectangle({ attrs: { body: { fill: 'red' }}});
            const before = el.get('attrs');
            el.removeAttr('body/fill');
            assert.equal(before.body.fill, 'red', 'the previous record is intact');
            assert.notOk('fill' in el.get('attrs').body);
            assert.strictEqual(el.get('attrs').label, before.label);
        });

        QUnit.test('defaults are shared between cells, not copied', function(assert) {
            const a = new joint.shapes.standard.Rectangle();
            const b = new joint.shapes.standard.Rectangle({ attrs: { body: { fill: 'red' }}});
            assert.strictEqual(a.get('attrs').label, b.get('attrs').label);
            assert.strictEqual(a.get('attrs').body, joint.shapes.standard.Rectangle.prototype.defaults.attrs.body);
            assert.notStrictEqual(b.get('attrs').body, a.get('attrs').body);
            assert.ok(b.get('attrs').body.stroke, 'default keys are still visible');
        });

        QUnit.test('shared defaults are frozen', function(assert) {
            const el = new joint.shapes.standard.Rectangle();
            assert.ok(Object.isFrozen(el.get('attrs').label));
            assert.throws(() => { el.get('attrs').label.fill = 'red'; }, TypeError);
        });

        QUnit.test('constructor arrays replace default arrays', function(assert) {
            const Shape = joint.dia.Element.define('test.ArrayDefaults', { items: [1, 2, 3] });
            const el = new Shape({ items: [9] });
            assert.deepEqual(el.get('items'), [9]);
        });

        QUnit.test('link.router(fn) stores the function', function(assert) {
            const router = () => [];
            const link = new joint.shapes.standard.Link();
            link.router(router);
            assert.strictEqual(link.router(), router);
        });
    });
});
