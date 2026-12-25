// SPDX-License-Identifier: GPL-3.0-only

export const LUA_ACTIONS = ['pause', 'cancel_pause', 'resume', 'step', 'set_breakpoint',
  'remove_breakpoint', 'clear_breakpoints', 'stop'];

function checkName(name) {
  if (typeof name !== 'string' || !name || name.trim() !== name || name.length > 64) {
    throw new Error('Checkpoint names must be 1–64 characters without surrounding whitespace.');
  }
}

/** Per-job state. A pause holds only the reply, never the process command queue. */
export class LuaCheckpoints {
  points = new Map();
  breaks = new Set();
  history = [];
  pending = false;
  held = null;

  constructor(checkpoints = [], breakpoints = []) {
    if (!Array.isArray(checkpoints) || checkpoints.length > 100 || !Array.isArray(breakpoints) || breakpoints.length > 100) {
      throw new Error('checkpoints and breakpoints must be arrays of at most 100 entries.');
    }
    for (const point of checkpoints) {
      checkName(point?.name);
      if (Object.keys(point).some(k => !['name', 'description'].includes(k)) ||
          (point.description !== undefined && (typeof point.description !== 'string' || point.description.length > 200))) {
        throw new Error('Expected {name, description?} with a description of at most 200 characters.');
      }
      if (this.points.has(point.name)) throw new Error(`Duplicate checkpoint: ${point.name}`);
      this.points.set(point.name, { ...point, hits: 0 });
    }
    this.declared = this.points.size > 0;
    for (const name of breakpoints) this.control('set_breakpoint', name);
  }

  point(name) {
    checkName(name);
    if (!this.points.has(name)) {
      if (this.declared) throw new Error(`Undeclared checkpoint: ${name}`);
      if (this.points.size >= 100) throw new Error('Too many distinct checkpoints.');
      this.points.set(name, { name, hits: 0 });
    }
    return this.points.get(name);
  }

  arrive({ name, data, pause }, release) {
    const point = this.point(name);
    const entry = { name, hit: ++point.hits, data, timestamp: Date.now() };
    this.history.push(entry);
    if (this.history.length > 20) this.history.shift();
    const reason = this.breaks.has(name) ? 'breakpoint' : pause ? 'script' : this.pending ? 'pause' : null;
    if (!reason) return false;
    this.pending = false;
    this.held = { reason, release };
    return true;
  }

  control(action, checkpoint) {
    if (action !== 'set_breakpoint' && action !== 'remove_breakpoint' && checkpoint !== undefined) {
      throw new Error('checkpoint is only valid for set_breakpoint or remove_breakpoint.');
    }
    switch (action) {
      case 'set_breakpoint':
        this.breaks.add(this.point(checkpoint).name);
        break;
      case 'remove_breakpoint':
        checkName(checkpoint);
        if (!this.breaks.delete(checkpoint)) throw new Error('Breakpoint is not set.');
        break;
      case 'clear_breakpoints': this.breaks.clear(); break;
      case 'pause':
        if (this.held) throw new Error('Already paused.');
        this.pending = true;
        break;
      case 'cancel_pause':
        if (!this.pending) throw new Error('No pending pause.');
        this.pending = false;
        break;
      case 'step':
      case 'resume': {
        if (!this.held) throw new Error('Task is not paused.');
        const { release } = this.held;
        this.held = null;
        this.pending = action === 'step';
        release();
        break;
      }
      default: throw new Error(`Unknown Lua control action: ${action}`);
    }
  }

  status(limit = 5) {
    return {
      status: this.held ? 'paused' : this.pending ? 'pause_pending' : 'running',
      reason: this.held?.reason,
      last_checkpoint: this.history.at(-1) ?? null,
      checkpoints: [...this.points.values()],
      breakpoints: [...this.breaks],
      history: limit ? this.history.slice(-limit) : [],
    };
  }
}
