/* eslint-disable unicorn/consistent-function-scoping */
import { createAtom } from '../atom';

describe('createAtom', () => {
  const flushAtom = () => new Promise<void>((resolve) => queueMicrotask(resolve));

  it('returns initial value', () => {
    const atom = createAtom(42);
    expect(atom.get()).toBe(42);
  });

  it('sets a direct value', () => {
    const atom = createAtom(0);
    atom.set(10);
    expect(atom.get()).toBe(10);
  });

  it('sets via updater function', () => {
    const atom = createAtom(5);
    atom.set((previous) => (previous ?? 0) + 3);
    expect(atom.get()).toBe(8);
  });

  it('skips update when value is strictly equal', () => {
    const atom = createAtom({ x: 1 });
    const listener = jest.fn();
    atom.subscribe(listener);

    const same = atom.get();
    atom.set(same!);

    expect(listener).not.toHaveBeenCalled();
  });

  it('notifies listeners on change', async () => {
    const atom = createAtom('hello');
    const listener = jest.fn();
    atom.subscribe(listener);

    atom.set('world');
    await flushAtom();

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('notifies multiple listeners', async () => {
    const atom = createAtom(0);
    const listener1 = jest.fn();
    const listener2 = jest.fn();
    atom.subscribe(listener1);
    atom.subscribe(listener2);

    atom.set(1);
    await flushAtom();

    expect(listener1).toHaveBeenCalledTimes(1);
    expect(listener2).toHaveBeenCalledTimes(1);
  });

  it('unsubscribe stops notifications', async () => {
    const atom = createAtom(0);
    const listener = jest.fn();
    const unsubscribe = atom.subscribe(listener);

    atom.set(1);
    await flushAtom();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();

    atom.set(2);
    await flushAtom();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('notifies via microtask scheduler', async () => {
    const atom = createAtom(0);
    const listener = jest.fn();
    atom.subscribe(listener);

    atom.set(1);

    expect(atom.get()).toBe(1);
    expect(listener).not.toHaveBeenCalled();

    await flushAtom();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('works with complex objects', async () => {
    const atom = createAtom({ count: 0, measuredCount: 0 });
    const listener = jest.fn();
    atom.subscribe(listener);

    atom.set({ count: 5, measuredCount: 3 });
    await flushAtom();

    expect(atom.get()).toEqual({ count: 5, measuredCount: 3 });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('updater receives current value', () => {
    const atom = createAtom({ count: 0, measuredCount: 0 });

    atom.set((previous) => ({
      count: (previous?.count ?? 0) + 1,
      measuredCount: (previous?.measuredCount ?? 0) + 1,
    }));

    expect(atom.get()).toEqual({ count: 1, measuredCount: 1 });
  });
});
