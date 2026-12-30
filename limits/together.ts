// Saving to disk is by far the slowest step. Work that arrives together shares one save.
import type { Database } from "bun:sqlite";

/// Returns a function that runs work inside the next shared save. Its promise settles only after the disk has it,
/// so nobody is told "done" about something a crash could still undo. Work that fails is undone alone.
export function together(db: Database) {
  let waiting: { run: () => void; done: () => void; fail: (error: unknown) => void }[] = [];
  const save = () => {
    const group = waiting;
    waiting = [];
    try {
      db.transaction(() => { for (const work of group) work.run(); }).immediate();
    } catch (error) {
      for (const work of group) work.fail(error);
      return;
    }
    for (const work of group) work.done();
  };
  return <T>(work: () => T): Promise<T> => new Promise<T>((resolve, reject) => {
    let settle = () => {};
    waiting.push({
      run: () => {
        try { const value = db.transaction(work)(); settle = () => resolve(value); }
        catch (error) { settle = () => reject(error); }
      },
      done: () => settle(),
      fail: reject,
    });
    if (waiting.length === 1) setImmediate(save);
  });
}
