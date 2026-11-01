/**
 * Undo/redo command stack over immutable snapshots of a list. Every edit pushes {label, before, after};
 * undo returns `before`, redo returns `after`. A new push clears the redo branch.
 */
export interface Command<T> {
  label: string;
  before: T;
  after: T;
}

export class CommandStack<T> {
  private undoStack: Array<Command<T>> = [];
  private redoStack: Array<Command<T>> = [];

  constructor(private readonly limit = 200) {}

  push(label: string, before: T, after: T): void {
    this.undoStack.push({ label, before, after });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack = [];
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** State to restore, or undefined when there is nothing to undo. */
  undo(): { label: string; state: T } | undefined {
    const c = this.undoStack.pop();
    if (!c) return undefined;
    this.redoStack.push(c);
    return { label: c.label, state: c.before };
  }

  redo(): { label: string; state: T } | undefined {
    const c = this.redoStack.pop();
    if (!c) return undefined;
    this.undoStack.push(c);
    return { label: c.label, state: c.after };
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  get size(): { undo: number; redo: number } {
    return { undo: this.undoStack.length, redo: this.redoStack.length };
  }
}
