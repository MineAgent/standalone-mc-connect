// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 MineAgent
//
// 便利工具的描述、参数和请求规则移植自 dsh-mc-connect 的 Minecraft 直连桥
// （GPL-3.0-only）。

import { McError, requestBytes, requestText } from '../mc/http.js';

const TIMEOUT = Object.freeze({
  read: 15_000,
  status: 5_000,
  screenshot: 20_000,
  control: 150_000,
  op: 180_000,
  baritone: 15_000,
  killaura: 15_000,
});

const PREFIXES = Object.freeze([
  { key: 'ctl', label: '/ctl controls' },
  { key: 'aif', label: '/aif read-only status' },
  { key: 'op', label: '/op crafting/containers/placement' },
  { key: 'bt', label: '/bt Baritone' },
  { key: 'ka', label: '/ka Kill Aura' },
]);

const KILLAURA_CONFIG_SCHEMA = {
  type: 'object',
  properties: {
    range: { type: 'number' },
    fov: { type: 'number' },
    minAttackCharge: { type: 'number' },
    rotation: { type: 'string', enum: ['silent', 'visible', 'none'] },
    priority: { type: 'string', enum: ['closest', 'lowestHealth', 'health', 'angle'] },
    targetPlayers: { type: 'boolean' },
    attackHostile: { type: 'boolean' },
    attackFriendlyDrops: { type: 'boolean' },
    attackFriendlyNoDrops: { type: 'boolean' },
    denyTargets: { type: 'array', items: { type: 'string' } },
    alwaysTargetsHigh: { type: 'array', items: { type: 'string' } },
    alwaysTargetsMedium: { type: 'array', items: { type: 'string' } },
    alwaysTargetsLow: { type: 'array', items: { type: 'string' } },
    alwaysTargetsLowest: { type: 'array', items: { type: 'string' } },
    targetArmorStands: { type: 'boolean' },
    ignoreInvisible: { type: 'boolean' },
    throughWalls: { type: 'boolean' },
    pauseInScreens: { type: 'boolean' },
    pauseWhileUsingItem: { type: 'boolean' },
  },
  additionalProperties: false,
  description:
    'Only for action=config: update only supplied fields (range 0.5–6.0, fov 1–360, minAttackCharge 0–1). Entity ID array entries may omit the minecraft: prefix. Any invalid field causes the entire request to return 400 without changing the file.',
};

const KILLAURA_BOOLEAN_FIELDS = new Set([
  'targetPlayers',
  'attackHostile',
  'attackFriendlyDrops',
  'attackFriendlyNoDrops',
  'targetArmorStands',
  'ignoreInvisible',
  'throughWalls',
  'pauseInScreens',
  'pauseWhileUsingItem',
]);

const KILLAURA_ARRAY_FIELDS = new Set([
  'denyTargets',
  'alwaysTargetsHigh',
  'alwaysTargetsMedium',
  'alwaysTargetsLow',
  'alwaysTargetsLowest',
]);

const KILLAURA_ENUM_FIELDS = {
  rotation: ['silent', 'visible', 'none'],
  priority: ['closest', 'lowestHealth', 'health', 'angle'],
};

const KILLAURA_NUMBER_FIELDS = new Set(['range', 'fov', 'minAttackCharge']);

/**
 * 拒绝没有在 schema 里声明的参数。
 * @param {Record<string, unknown>} args 工具参数。
 * @param {readonly string[]} allowed 允许的参数名。
 * @returns {void}
 */
function assertAllowed(args, allowed) {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length > 0) {
    throw new McError(`Unsupported parameters: ${extra.join(', ')}.`);
  }
}

/**
 * 要求一个非空字符串；返回去空白后的值。
 * @param {unknown} value 参数值。
 * @param {string} field 参数名。
 * @returns {string} 非空文本。
 */
function requireCommand(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new McError(`${field} must not be empty.`);
  }
  return value.trim();
}

/**
 * 要求一个非空、不含空白的字符串。
 * @param {unknown} value 参数值。
 * @param {string} field 参数名。
 * @returns {string} 单个 token。
 */
function requireToken(value, field) {
  const text = requireCommand(value, field);
  if (/\s/.test(text)) {
    throw new McError(`${field} must not contain whitespace.`);
  }
  return text;
}

/**
 * 校验枚举参数。
 * @param {unknown} value 参数值。
 * @param {readonly string[]} allowed 允许值。
 * @param {string} field 参数名。
 * @param {string} [fallback] 缺失时的默认值。
 * @returns {string} 合法值。
 */
function enumValue(value, allowed, field, fallback) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new McError(`${field} must be one of ${allowed.join('/')}.`);
  }
  return value;
}

/**
 * 归一化有界整数参数。
 * @param {unknown} value 参数值。
 * @param {number} min 最小值。
 * @param {number} max 最大值。
 * @param {string} field 参数名。
 * @param {number} fallback 缺失时的默认值。
 * @returns {number} 合法整数。
 */
function integerValue(value, min, max, field, fallback) {
  if (value === undefined) return fallback;
  const number = typeof value === 'string' && value.trim().length > 0 ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
    throw new McError(`${field} must be an integer from ${min} to ${max}.`);
  }
  return number;
}

/**
 * 校验必填整数参数。
 * @param {unknown} value 参数值。
 * @param {number} min 最小值。
 * @param {number} max 最大值。
 * @param {string} field 参数名。
 * @returns {number} 合法整数。
 */
function requiredInteger(value, min, max, field) {
  if (value === undefined) throw new McError(`${field} must not be empty.`);
  return integerValue(value, min, max, field, min);
}

/** interact 各 action 允许的参数。 */
const INTERACT_FIELDS = {
  list: ['radius'],
  use: ['index'],
  block: ['x', 'y', 'z'],
  entity: ['id'],
};

/**
 * 校验 mc_interact 参数并拼出 Craft Command 的请求体。
 * @param {Record<string, unknown>} args 工具参数。
 * @returns {string} 发给 /op/ 的请求体。
 */
function interactBody(args) {
  const action = enumValue(args.action, Object.keys(INTERACT_FIELDS), 'action');
  const extra = Object.keys(args).filter(
    (key) => key !== 'action' && !INTERACT_FIELDS[action].includes(key),
  );
  if (extra.length > 0) {
    throw new McError(`action=${action} does not accept ${extra.join(', ')}.`);
  }
  if (action === 'list') {
    return `interact list ${integerValue(args.radius, 1, 20, 'radius', 15)}`;
  }
  if (action === 'use') {
    return `interact ${requiredInteger(args.index, 1, 4096, 'index')}`;
  }
  if (action === 'block') {
    const x = requiredInteger(args.x, -30_000_000, 30_000_000, 'x');
    const y = requiredInteger(args.y, -30_000_000, 30_000_000, 'y');
    const z = requiredInteger(args.z, -30_000_000, 30_000_000, 'z');
    return `interact block ${x} ${y} ${z}`;
  }
  return `interact entity ${requiredInteger(args.id, 1, 2_147_483_647, 'id')}`;
}

/**
 * 校验 Kill Aura 的部分配置。
 * @param {unknown} config 配置对象。
 * @returns {void}
 */
function validateKillauraConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).length === 0) {
    throw new McError('action=config requires at least one config field.');
  }
  for (const [key, value] of Object.entries(config)) {
    if (!Object.hasOwn(KILLAURA_CONFIG_SCHEMA.properties, key)) {
      throw new McError(`config does not accept field ${key}.`);
    }
    if (KILLAURA_BOOLEAN_FIELDS.has(key)) {
      if (typeof value !== 'boolean') throw new McError(`config.${key} must be a boolean.`);
      continue;
    }
    if (KILLAURA_NUMBER_FIELDS.has(key)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new McError(`config.${key} must be a number.`);
      }
      continue;
    }
    if (KILLAURA_ARRAY_FIELDS.has(key)) {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new McError(`config.${key} must be an array of strings.`);
      }
      continue;
    }
    const allowed = KILLAURA_ENUM_FIELDS[key];
    if (allowed !== undefined && (typeof value !== 'string' || !allowed.includes(value))) {
      throw new McError(`config.${key} must be one of ${allowed.join('/')}.`);
    }
  }
}

/**
 * 读取 PNG 的像素尺寸。
 * @param {Buffer} bytes PNG 字节。
 * @returns {{width: number, height: number}|undefined} 尺寸。
 */
function pngSize(bytes) {
  if (
    bytes.length >= 24
    && bytes[0] === 0x89
    && bytes.subarray(1, 4).toString('latin1') === 'PNG'
  ) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  return undefined;
}

/**
 * 尽量把 JSON 响应排版。
 * @param {string} text 响应文本。
 * @returns {string} 排版后的文本。
 */
function prettyJson(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return text;
  }
}

/**
 * 纯文本工具结果。
 * @param {string} value 文本。
 * @returns {{content: object[]}} 工具结果。
 */
function toolText(value) {
  return {
    content: [{ type: 'text', text: value.length > 0 ? value : '(Empty response)' }],
  };
}

/**
 * 读取一个 /aif 或 /ctl 快照。
 * @param {object} clients McClients。
 * @param {string} path 路径。
 * @param {string} emptyText 空响应占位。
 * @param {AbortSignal} signal 取消。
 * @returns {Promise<string>} 文本。
 */
async function snapshot(clients, path, emptyText, signal) {
  const text = (await requestText(clients, path, { timeoutMs: TIMEOUT.read, signal })).trim();
  return text.length > 0 ? text : emptyText;
}

/**
 * 向 /op/ 或 /bt/ 发送同步命令。
 * @param {object} clients McClients。
 * @param {string} path 路径。
 * @param {string} body 命令。
 * @param {number} timeoutMs 超时。
 * @param {AbortSignal} signal 取消。
 * @returns {Promise<string>} 去掉首尾空白的响应。
 */
async function postCommand(clients, path, body, timeoutMs, signal) {
  return (
    await requestText(clients, path, { method: 'POST', body, timeoutMs, signal })
  ).trim();
}

/**
 * 没有参数的工具校验。
 * @param {Record<string, unknown>} args 参数。
 * @returns {void}
 */
function validateNoArgs(args) {
  assertAllowed(args, []);
}

/**
 * 20 个便利工具的完整元数据。definitions 和 runtime 共用这一份。
 */
export const CONVENIENCE_TOOL_SPECS = [
  {
    name: 'mc_status',
    description:
      'Check whether the control service is running, whether all five interfaces are mounted (/ctl controls, /aif read-only status, /op crafting/containers/placement, /bt Baritone, /ka Kill Aura), and whether the client has entered a world. Also return the interface index. Run this first after starting the game or when any call fails.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      const index = await requestText(clients, '/', {
        timeoutMs: TIMEOUT.status,
        signal,
      });
      const mounted = {};
      for (const { key } of PREFIXES) {
        try {
          await requestText(clients, `/${key}/`, {
            method: 'HEAD',
            timeoutMs: TIMEOUT.status,
            signal,
          });
          mounted[key] = true;
        } catch (error) {
          if (signal.aborted) throw error;
          mounted[key] = false;
        }
      }

      let world = 'Unknown (/aif unavailable)';
      if (mounted.aif) {
        try {
          await requestText(clients, '/aif/info', {
            timeoutMs: TIMEOUT.status,
            signal,
          });
          world = 'In world';
        } catch (error) {
          if (signal.aborted) throw error;
          world = error instanceof Error && error.message.includes('HTTP 409')
            ? 'Not in world (main menu or loading)'
            : `Unknown (${error instanceof Error ? error.message : String(error)})`;
        }
      }

      return toolText([
        `Service: ${clients.baseUrl} reachable`,
        `World: ${world}`,
        ...PREFIXES.map(({ key, label }) => `${label}: ${mounted[key] ? 'available' : 'unavailable'}`),
        '',
        'Interface index:',
        index.trim(),
      ].join('\n'));
    },
  },
  {
    name: 'mc_help',
    description:
      'Return the authoritative, complete documentation for an interface (help text supplied by the in-game mod). It is the source of truth for syntax, key names, return codes, and limits. Use this to learn an unfamiliar interface first.',
    parameters: {
      type: 'object',
      properties: {
        prefix: {
          type: 'string',
          enum: ['ctl', 'aif', 'op', 'bt', 'ka'],
          description: 'ctl=control commands; aif=read-only status; op=crafting/containers/looking/eating/mining/placement; bt=Baritone commands; ka=Kill Aura',
        },
      },
      required: ['prefix'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      assertAllowed(args, ['prefix']);
      enumValue(args.prefix, ['ctl', 'aif', 'op', 'bt', 'ka'], 'prefix');
    },
    async run(args, { clients, signal }) {
      const prefix = enumValue(args.prefix, ['ctl', 'aif', 'op', 'bt', 'ka'], 'prefix');
      const text = await requestText(clients, `/${prefix}/`, {
        timeoutMs: TIMEOUT.read,
        signal,
      });
      return toolText(text.trim());
    },
  },
  {
    name: 'mc_player',
    description:
      'Read coordinates, orientation (yaw/pitch), health, hunger, experience, status effects, and the block targeted by the crosshair with its light level. Check the target block before placing, mining, or right-clicking; `未选中` means the crosshair is not pointing at a block.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/aif/info', '(No player status received)', signal));
    },
  },
  {
    name: 'mc_inventory',
    description: 'Read inventory, offhand, armor, hotbar, and the contents of the currently open furnace/chest.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/aif/inventory', '(Inventory is empty)', signal));
    },
  },
  {
    name: 'mc_world',
    description: 'Read the current dimension, game time and day count, and weather.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/aif/world', '(No world status received)', signal));
    },
  },
  {
    name: 'mc_chat',
    description: 'Read everything that has appeared in chat since the last read. Reading clears the buffer; only new content is returned.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/aif/msg', '(No new chat messages)', signal));
    },
  },
  {
    name: 'mc_screenshot',
    description: 'Capture the current game frame and return it as an image.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal, saveImage }) {
      const { bytes } = await requestBytes(clients, '/ctl/prtsc', {
        timeoutMs: TIMEOUT.screenshot,
        signal,
      });
      const size = pngSize(bytes);
      const text = `Current frame captured${size ? `: ${size.width}×${size.height}` : ''} (PNG, window pixel coordinates; mc_cursor and mouse goto use the same coordinate system)`;
      const saved = saveImage(bytes, 'image/png');
      return {
        content: [
          { type: 'text', text },
          saved,
        ],
      };
    },
  },
  {
    name: 'mc_cursor',
    description: 'Read the current mouse cursor position. Clicks after mouse goto target these coordinates.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/ctl/mouse', '(No cursor position received)', signal));
    },
  },
  {
    name: 'mc_control',
    description:
      'Send an input sequence to the game, separated by newlines or `;`, executed strictly in order. Timed key/mouse actions are queued; return as soon as the command is accepted, with results delivered later as a message. Commands containing `type`/`typeEnter` require a focused text field; otherwise the entire request fails without executing anything. mouse goto works only while a screen is open (use mc_look to turn in the world).',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description:
            'Nonempty mcctl command text. Common commands: `W 500` holds W for 500ms (default 50); `W+Ctrl 100` holds multiple keys; `mouse left|right|mid [ms]`; `mouse move <dx> <dy>` moves relatively (+right +down); `mouse goto <x> <y>` moves to window pixel coordinates; `mouse scroll <n>`; `delay <ms> <command>`; `release` immediately releases everything; `chat <text>` sends chat (a leading `/` makes it a command); `type <text>` types into the focused text field (`\\n` means Enter); `typeEnter` presses Enter in the text field. Key names are case-insensitive: A–Z, 0–9, F1–F12, SPACE/TAB/ENTER/BACKSPACE/ESC/UP/DOWN/LEFT/RIGHT, etc. Each duration and delay is limited to 600000ms. Use mc_help for full syntax.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    async: true,
    validate(args) {
      assertAllowed(args, ['command']);
      requireCommand(args.command, 'command');
    },
    async run(args, { clients, signal }) {
      const command = requireCommand(args.command, 'command');
      const body = await requestText(clients, '/ctl/', {
        method: 'POST',
        body: command,
        timeoutMs: TIMEOUT.control,
        signal,
      });
      let summary = body.trim();
      try {
        const parsed = JSON.parse(body);
        const actions = Array.isArray(parsed.actions) ? parsed.actions : [];
        summary = `Accepted ${actions.length} actions: ${actions.join(' → ') || '(none)'}\nQueued requests: ${parsed.queued}, in world: ${parsed.inWorld}`;
      } catch {
        // 正文不是 JSON（理论上不会）时原样返回。
      }
      return toolText(summary);
    },
  },
  {
    name: 'mc_craft',
    description: 'Craft items using materials in the inventory.',
    parameters: {
      type: 'object',
      properties: {
        item: {
          type: 'string',
          description: 'Item ID to craft; the namespace may be omitted (for example crafting_table or minecraft:crafting_table).',
        },
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 2304,
          description: 'Number of finished items to craft; defaults to 1, rounded up to whole crafting operations.',
        },
      },
      required: ['item'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      assertAllowed(args, ['item', 'amount']);
      requireToken(args.item, 'item');
      integerValue(args.amount, 1, 2304, 'amount', 1);
    },
    async run(args, { clients, signal }) {
      const item = requireToken(args.item, 'item');
      const amount = integerValue(args.amount, 1, 2304, 'amount', 1);
      const body = await postCommand(clients, '/op/', `craft ${item} ${amount}`, TIMEOUT.op, signal);
      return toolText(body);
    },
  },
  {
    name: 'mc_hotbar',
    description:
      'Swap an inventory item into hotbar slot N in one click. Match only the first stack with the same item ID; the displaced item returns to the original slot.',
    parameters: {
      type: 'object',
      properties: {
        item: {
          type: 'string',
          description: 'Item ID to move to the hotbar; the namespace may be omitted.',
        },
        slot: {
          type: 'integer',
          minimum: 1,
          maximum: 9,
          description: 'Target hotbar slot, 1–9; defaults to 1.',
        },
      },
      required: ['item'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      assertAllowed(args, ['item', 'slot']);
      requireToken(args.item, 'item');
      integerValue(args.slot, 1, 9, 'slot', 1);
    },
    async run(args, { clients, signal }) {
      const item = requireToken(args.item, 'item');
      const slot = integerValue(args.slot, 1, 9, 'slot', 1);
      const body = await postCommand(clients, '/op/', `inventory ${item} ${slot}`, TIMEOUT.op, signal);
      return toolText(body);
    },
  },
  {
    name: 'mc_furnace',
    description:
      'Insert or remove items in an open furnace/blast furnace/smoker screen and wait for completion. First right-click to open the corresponding screen. put supports only raw or fuel; get supports raw/fuel/product. If the output stack cannot be split, the entire stack is taken.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['put', 'get'],
          description: 'put=insert; get=remove.',
        },
        slot: {
          type: 'string',
          enum: ['raw', 'fuel', 'product'],
          description: 'raw=input slot; fuel=fuel slot; product=output slot (get only).',
        },
        item: {
          type: 'string',
          description: 'Required for action=put: item ID to insert, with optional namespace. Do not provide for action=get.',
        },
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 6400,
          description: 'Quantity; defaults to 1.',
        },
      },
      required: ['action', 'slot'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      assertAllowed(args, ['action', 'slot', 'item', 'amount']);
      const action = enumValue(args.action, ['put', 'get'], 'action');
      const slot = enumValue(args.slot, ['raw', 'fuel', 'product'], 'slot');
      integerValue(args.amount, 1, 6400, 'amount', 1);
      if (action === 'put') {
        if (slot === 'product') throw new McError('For action=put, slot must be raw/fuel.');
        requireToken(args.item, 'item');
      } else if (args.item !== undefined) {
        throw new McError('action=get does not accept item.');
      }
    },
    async run(args, { clients, signal }) {
      const action = enumValue(args.action, ['put', 'get'], 'action');
      const slot = enumValue(args.slot, ['raw', 'fuel', 'product'], 'slot');
      const amount = integerValue(args.amount, 1, 6400, 'amount', 1);
      let body;
      if (action === 'put') {
        const item = requireToken(args.item, 'item');
        body = `furnace put ${slot} ${item} ${amount}`;
      } else {
        body = `furnace get ${slot} ${amount}`;
      }
      return toolText(await postCommand(clients, '/op/', body, TIMEOUT.op, signal));
    },
  },
  {
    name: 'mc_chest',
    description:
      'Insert or remove items in an open chest/trapped chest/large chest/barrel screen and wait for completion. First right-click to open the corresponding screen. Only stacks with matching item IDs and components are matched; no items move on failure.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['put', 'get'],
          description: 'put=insert into the chest; get=remove from the chest.',
        },
        item: {
          type: 'string',
          description: 'Item ID to insert or remove; the namespace may be omitted.',
        },
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 6400,
          description: 'Quantity; defaults to 1.',
        },
      },
      required: ['action', 'item'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      assertAllowed(args, ['action', 'item', 'amount']);
      enumValue(args.action, ['put', 'get'], 'action');
      requireToken(args.item, 'item');
      integerValue(args.amount, 1, 6400, 'amount', 1);
    },
    async run(args, { clients, signal }) {
      const action = enumValue(args.action, ['put', 'get'], 'action');
      const item = requireToken(args.item, 'item');
      const amount = integerValue(args.amount, 1, 6400, 'amount', 1);
      return toolText(
        await postCommand(clients, '/op/', `chest ${action} ${item} ${amount}`, TIMEOUT.op, signal),
      );
    },
  },
  {
    name: 'mc_look',
    description:
      'Turn the view. yaw may exceed ±180; pitch is limited to -90..90. angle supports relative values with `~`: 90 is absolute, ~0.1 adds 0.1°, ~-20 subtracts 20°, and ~ leaves it unchanged.',
    parameters: {
      type: 'object',
      properties: {
        axis: {
          type: 'string',
          enum: ['yaw', 'pitch'],
          description: 'yaw=horizontal rotation; pitch=vertical rotation.',
        },
        angle: {
          type: 'string',
          description: 'Angle, supporting relative `~` notation: 90, ~0.1, ~-20, ~.',
        },
      },
      required: ['axis', 'angle'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      assertAllowed(args, ['axis', 'angle']);
      enumValue(args.axis, ['yaw', 'pitch'], 'axis');
      requireToken(args.angle, 'angle');
    },
    async run(args, { clients, signal }) {
      const axis = enumValue(args.axis, ['yaw', 'pitch'], 'axis');
      const angle = requireToken(args.angle, 'angle');
      return toolText(
        await postCommand(clients, '/op/', `look ${axis} ${angle}`, TIMEOUT.op, signal),
      );
    },
  },
  {
    name: 'mc_eat',
    description: 'Eat or drink the consumable item in the main hand.',
    parameters: {
      type: 'object',
      properties: {
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 2304,
          description: 'Quantity to consume; defaults to 1 and cannot exceed the main-hand stack size.',
        },
      },
      additionalProperties: false,
    },
    async: true,
    validate(args) {
      assertAllowed(args, ['amount']);
      integerValue(args.amount, 1, 2304, 'amount', 1);
    },
    async run(args, { clients, signal }) {
      const amount = integerValue(args.amount, 1, 2304, 'amount', 1);
      return toolText(
        await postCommand(clients, '/op/', `eat ${amount}`, TIMEOUT.op, signal),
      );
    },
  },
  {
    name: 'mc_mine',
    description: 'Mine the block targeted by the crosshair using the current main-hand item.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: true,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await postCommand(clients, '/op/', 'mine', TIMEOUT.op, signal));
    },
  },
  {
    name: 'mc_place',
    description:
      'Place the main-hand block at the crosshair target, equivalent to one right-click. If placement fails, return the reason. Prefer this over right-clicking with mc_control.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await postCommand(clients, '/op/', 'place', TIMEOUT.op, signal));
    },
  },
  {
    name: 'mc_interact',
    description:
      'Right-click interaction. action=list scans nearby interactable blocks/entities (radius defaults to 15, maximum 20); action=use interacts with list entry index; action=block interacts with a block at integer coordinates; action=entity interacts with entity id. Use only the current main-hand item, without switching items or moving closer. Do not wait for the server to open container/trading screens; hits follow vanilla crosshair targeting.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'use', 'block', 'entity'],
          description:
            'list=scan nearby targets; use=interact with list entry index; block=interact with a block at coordinates; entity=interact with an entity.',
        },
        radius: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Only for action=list: scan radius in blocks; defaults to 15, maximum 20.',
        },
        index: {
          type: 'integer',
          minimum: 1,
          maximum: 4096,
          description:
            'Only for action=use: list index starting at 1. Rescan using the most recent list radius, or 15 if list has never been called.',
        },
        x: {
          type: 'integer',
          minimum: -30_000_000,
          maximum: 30_000_000,
          description: 'Only for action=block: integer X coordinate of the block.',
        },
        y: {
          type: 'integer',
          minimum: -30_000_000,
          maximum: 30_000_000,
          description: 'Only for action=block: integer Y coordinate of the block.',
        },
        z: {
          type: 'integer',
          minimum: -30_000_000,
          maximum: 30_000_000,
          description: 'Only for action=block: integer Z coordinate of the block.',
        },
        id: {
          type: 'integer',
          minimum: 1,
          maximum: 2_147_483_647,
          description: 'Only for action=entity: numeric entity ID from the list.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      interactBody(args);
    },
    async run(args, { clients, signal }) {
      const body = interactBody(args);
      return toolText(await postCommand(clients, '/op/', body, TIMEOUT.op, signal));
    },
  },
  {
    name: 'mc_baritone',
    description:
      'Execute one Baritone command (pathfinding / automatic gathering / stopping). Equivalent to `#<command>` in chat, but without sending a chat packet; only one command per call. Command output still appears in chat; read it with mc_chat.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description:
            'One nonempty Baritone command. Common commands: `goal <x> <y> <z>` or `goal ~ ~ ~20`; `goto <x> <y> <z>`; `mine <block-id>`; `stop`; `proc`. Use mc_help({prefix:"bt"}) for full syntax.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      assertAllowed(args, ['command']);
      requireCommand(args.command, 'command');
    },
    async run(args, { clients, signal }) {
      const command = requireCommand(args.command, 'command');
      const body = await requestText(clients, '/bt/', {
        method: 'POST',
        body: command,
        timeoutMs: TIMEOUT.baritone,
        signal,
      });
      return toolText(body.trim());
    },
  },
  {
    name: 'mc_killaura',
    description:
      'Read or modify Kill Aura: `state` reads the current state and targets; `on` / `off` / `toggle` control activation (idempotent); `reload` rereads config/killaura.json; `config` partially updates the supplied fields. Targets are classified as hostile / neutral / friendly with drops / friendly without drops. Exclude targets with denyTargets or force them at four priority levels with alwaysTargetsHigh/Medium/Low/Lowest. All write operations return the complete state JSON. Activation is not persisted; it is off after restarting the game.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['state', 'on', 'off', 'toggle', 'reload', 'config'],
          description: 'state=read state; on/off/toggle=control activation; reload=reread the configuration file; config=update configuration using the config object',
        },
        config: KILLAURA_CONFIG_SCHEMA,
      },
      required: ['action'],
      additionalProperties: false,
    },
    async: false,
    validate(args) {
      assertAllowed(args, ['action', 'config']);
      const action = enumValue(args.action, ['state', 'on', 'off', 'toggle', 'reload', 'config'], 'action');
      if (action === 'config') {
        validateKillauraConfig(args.config);
      } else if (args.config !== undefined) {
        throw new McError('config can only be used with action=config.');
      }
    },
    async run(args, { clients, signal }) {
      const action = enumValue(args.action, ['state', 'on', 'off', 'toggle', 'reload', 'config'], 'action');
      if (action === 'config') {
        validateKillauraConfig(args.config);
        const body = await requestText(clients, '/ka/config', {
          method: 'POST',
          body: JSON.stringify(args.config),
          headers: { 'content-type': 'application/json' },
          timeoutMs: TIMEOUT.killaura,
          signal,
        });
        return toolText(prettyJson(body.trim()));
      }
      const body = await requestText(
        clients,
        action === 'state' ? '/ka/state' : `/ka/${action}`,
        {
          method: action === 'state' ? 'GET' : 'POST',
          timeoutMs: TIMEOUT.killaura,
          signal,
        },
      );
      return toolText(prettyJson(body.trim()));
    },
  },
];

export const CONVENIENCE_TOOLS_BY_NAME = new Map(
  CONVENIENCE_TOOL_SPECS.map((spec) => [spec.name, spec]),
);
