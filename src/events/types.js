// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent

/**
 * 已知事件类型。未列出的类型仍然可以订阅和接收。
 */
export const KNOWN_EVENT_TYPES = Object.freeze([
  'player_hurt',
  'item_pickup',
  'chat',
  'hunger_change',
  'can_sleep',
  'baritone_task_end',
  'dimension_change',
  'player_death',
  'player_respawn',
]);
