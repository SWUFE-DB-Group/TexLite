import type { AnchorSource } from "../shared/sourceCommentAnchors.js";

const COALESCE_LEAF_LENGTH = 128;

interface RopeLeaf {
  readonly leaf: true;
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly length: number;
  readonly height: 1;
}

interface RopeBranch {
  readonly leaf: false;
  readonly left: RopeNode;
  readonly right: RopeNode;
  readonly length: number;
  readonly height: number;
}

type RopeNode = RopeLeaf | RopeBranch;

function makeLeaf(text: string, start = 0, end = text.length): RopeLeaf | null {
  return end > start ? { leaf: true, text, start, end, length: end - start, height: 1 } : null;
}

function makeBranch(left: RopeNode, right: RopeNode): RopeNode {
  if (left.leaf && right.leaf) {
    if (left.text === right.text && left.end === right.start) {
      return {
        leaf: true,
        text: left.text,
        start: left.start,
        end: right.end,
        length: left.length + right.length,
        height: 1
      };
    }
    if (left.length + right.length <= COALESCE_LEAF_LENGTH) {
      const merged = left.text.slice(left.start, left.end) + right.text.slice(right.start, right.end);
      return { leaf: true, text: merged, start: 0, end: merged.length, length: merged.length, height: 1 };
    }
  }
  return {
    leaf: false,
    left,
    right,
    length: left.length + right.length,
    height: Math.max(left.height, right.height) + 1
  };
}

function balance(left: RopeNode, right: RopeNode): RopeNode {
  if (left.height > right.height + 1 && !left.leaf) {
    if (left.left.height >= left.right.height) {
      return makeBranch(left.left, makeBranch(left.right, right));
    }
    const lr = left.right as RopeBranch;
    return makeBranch(makeBranch(left.left, lr.left), makeBranch(lr.right, right));
  }
  if (right.height > left.height + 1 && !right.leaf) {
    if (right.right.height >= right.left.height) {
      return makeBranch(makeBranch(left, right.left), right.right);
    }
    const rl = right.left as RopeBranch;
    return makeBranch(makeBranch(left, rl.left), makeBranch(rl.right, right.right));
  }
  return makeBranch(left, right);
}

function concat(left: RopeNode | null, right: RopeNode | null): RopeNode | null {
  if (!left) return right;
  if (!right) return left;
  if (left.height > right.height + 1 && !left.leaf) {
    return balance(left.left, concat(left.right, right)!);
  }
  if (right.height > left.height + 1 && !right.leaf) {
    return balance(concat(left, right.left)!, right.right);
  }
  return makeBranch(left, right);
}

function split(node: RopeNode | null, offset: number): [RopeNode | null, RopeNode | null] {
  if (!node || offset <= 0) return [null, node];
  if (offset >= node.length) return [node, null];
  if (node.leaf) {
    const mid = node.start + offset;
    return [makeLeaf(node.text, node.start, mid), makeLeaf(node.text, mid, node.end)];
  }
  if (offset === node.left.length) return [node.left, node.right];
  if (offset < node.left.length) {
    const [ll, lr] = split(node.left, offset);
    return [ll, concat(lr, node.right)];
  }
  const [rl, rr] = split(node.right, offset - node.left.length);
  return [concat(node.left, rl), rr];
}

function collectSlice(node: RopeNode, from: number, to: number, parts: string[]): void {
  if (node.leaf) {
    parts.push(node.text.slice(node.start + from, node.start + to));
    return;
  }
  const leftLen = node.left.length;
  if (from < leftLen) collectSlice(node.left, from, Math.min(to, leftLen), parts);
  if (to > leftLen) collectSlice(node.right, Math.max(0, from - leftLen), to - leftLen, parts);
}

function sliceNode(node: RopeNode | null, fromInput: number, toInput: number): string {
  if (!node) return "";
  const from = Math.max(0, Math.min(node.length, fromInput));
  const to = Math.max(from, Math.min(node.length, toInput));
  if (from >= to) return "";
  let current: RopeNode = node;
  let localFrom = from;
  let localTo = to;
  while (!current.leaf) {
    const leftLen = current.left.length;
    if (localTo <= leftLen) {
      current = current.left;
    } else if (localFrom >= leftLen) {
      current = current.right;
      localFrom -= leftLen;
      localTo -= leftLen;
    } else {
      const parts: string[] = [];
      collectSlice(current, localFrom, localTo, parts);
      return parts.join("");
    }
  }
  return current.text.slice(current.start + localFrom, current.start + localTo);
}

function equalsString(node: RopeNode | null, target: string): boolean {
  const length = node?.length ?? 0;
  if (length !== target.length) return false;
  if (!node) return true;
  const stack: RopeNode[] = [node];
  let offset = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!current.leaf) {
      stack.push(current.right, current.left);
      continue;
    }
    const len = current.length;
    if (!(current.text === target && current.start === offset)) {
      if (current.text.slice(current.start, current.end) !== target.slice(offset, offset + len)) {
        return false;
      }
    }
    offset += len;
  }
  return offset === target.length;
}

/**
 * Persistent AVL-balanced rope implementing `AnchorSource`. Allows replaying
 * many incremental edit batches against a large document in O(log P) per edit
 * while keeping both pre-edit and post-edit snapshots readable for anchor
 * mapping without copying the full document string on each batch.
 */
export class SourceRope implements AnchorSource {
  private constructor(private readonly root: RopeNode | null) {}

  static from(text: string): SourceRope {
    return new SourceRope(makeLeaf(text));
  }

  get length(): number {
    return this.root?.length ?? 0;
  }

  sliceString(from: number, to: number): string {
    return sliceNode(this.root, from, to);
  }

  applyEdits(edits: readonly { from: number; to: number; insert: string; insertLength?: number }[]): SourceRope | null {
    let cursor = 0;
    let rest = this.root;
    let built: RopeNode | null = null;
    const total = this.length;
    for (const edit of edits) {
      if (!Number.isInteger(edit.from) || !Number.isInteger(edit.to)
        || edit.from < cursor || edit.to < edit.from || edit.to > total) {
        return null;
      }
      if (edit.insertLength !== undefined && edit.insertLength !== edit.insert.length) {
        return null;
      }
      const [unchanged, afterFrom] = split(rest, edit.from - cursor);
      const [, afterTo] = split(afterFrom, edit.to - edit.from);
      built = concat(built, unchanged);
      if (edit.insert.length > 0) built = concat(built, makeLeaf(edit.insert));
      rest = afterTo;
      cursor = edit.to;
    }
    return new SourceRope(concat(built, rest));
  }

  equals(target: string): boolean {
    return equalsString(this.root, target);
  }
}
