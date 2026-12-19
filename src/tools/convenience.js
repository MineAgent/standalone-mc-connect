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
  { key: 'ctl', label: '/ctl 控制' },
  { key: 'aif', label: '/aif 只读状态' },
  { key: 'op', label: '/op 合成/容器/放置' },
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
    '仅 action=config 时使用：只改出现的字段（range 0.5–6.0、fov 1–360、minAttackCharge 0–1）；实体 ID 数组元素可省略 minecraft: 前缀；任一字段非法时整个请求 400、文件不改。',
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
    throw new McError(`不接受参数：${extra.join('、')}。`);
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
    throw new McError(`${field} 不能为空。`);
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
    throw new McError(`${field} 不能包含空白。`);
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
    throw new McError(`${field} 必须是 ${allowed.join('/')} 之一。`);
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
    throw new McError(`${field} 必须是 ${min}–${max} 的整数。`);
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
  if (value === undefined) throw new McError(`${field} 不能为空。`);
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
    throw new McError(`action=${action} 不接受 ${extra.join('、')}。`);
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
    throw new McError('action=config 至少要给一个 config 字段。');
  }
  for (const [key, value] of Object.entries(config)) {
    if (!Object.hasOwn(KILLAURA_CONFIG_SCHEMA.properties, key)) {
      throw new McError(`config 不接受字段 ${key}。`);
    }
    if (KILLAURA_BOOLEAN_FIELDS.has(key)) {
      if (typeof value !== 'boolean') throw new McError(`config.${key} 必须是布尔值。`);
      continue;
    }
    if (KILLAURA_NUMBER_FIELDS.has(key)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new McError(`config.${key} 必须是数字。`);
      }
      continue;
    }
    if (KILLAURA_ARRAY_FIELDS.has(key)) {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new McError(`config.${key} 必须是字符串数组。`);
      }
      continue;
    }
    const allowed = KILLAURA_ENUM_FIELDS[key];
    if (allowed !== undefined && (typeof value !== 'string' || !allowed.includes(value))) {
      throw new McError(`config.${key} 必须是 ${allowed.join('/')} 之一。`);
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
    content: [{ type: 'text', text: value.length > 0 ? value : '(空响应)' }],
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
      '检查控制服务是否在跑、/ctl（控制）、/aif（只读状态）、/op（合成/容器/放置）、/bt（Baritone）、/ka（Kill Aura）五个接口各是否挂载、客户端是否已进入世界，并给出接口索引。刚启动游戏或任何调用异常时先跑它。',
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

      let world = '未知（/aif 不可用）';
      if (mounted.aif) {
        try {
          await requestText(clients, '/aif/info', {
            timeoutMs: TIMEOUT.status,
            signal,
          });
          world = '已进入世界';
        } catch (error) {
          if (signal.aborted) throw error;
          world = error instanceof Error && error.message.includes('HTTP 409')
            ? '未进入世界（在主菜单或加载中）'
            : `未知（${error instanceof Error ? error.message : String(error)}）`;
        }
      }

      return toolText([
        `服务：${clients.baseUrl} 可连接`,
        `世界：${world}`,
        ...PREFIXES.map(({ key, label }) => `${label}：${mounted[key] ? '可用' : '不可用'}`),
        '',
        '接口索引：',
        index.trim(),
      ].join('\n'));
    },
  },
  {
    name: 'mc_help',
    description:
      '返回某个接口的权威完整说明（游戏内模组自带的帮助文本）。语法、按键名、返回码与限制都以它为准。新接口先用它看用法。',
    parameters: {
      type: 'object',
      properties: {
        prefix: {
          type: 'string',
          enum: ['ctl', 'aif', 'op', 'bt', 'ka'],
          description: 'ctl=控制命令；aif=只读状态；op=合成/容器/转向/食用/挖掘/放置；bt=Baritone 命令；ka=Kill Aura',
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
      '坐标、朝向（yaw/pitch）、生命、饱食、经验、状态效果，以及准星指向的目标方块和它的光照。放置/挖掘/右键前先看目标方块；`未选中` 表示准星不在方块上。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/aif/info', '(没有读到玩家状态)', signal));
    },
  },
  {
    name: 'mc_inventory',
    description: '背包、副手、盔甲、快捷栏，以及当前打开的熔炉/箱子里有什么。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/aif/inventory', '(背包是空的)', signal));
    },
  },
  {
    name: 'mc_world',
    description: '当前维度、游戏时间与天数、天气。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/aif/world', '(没有读到世界状态)', signal));
    },
  },
  {
    name: 'mc_chat',
    description: '自上次读取以来聊天栏出现的一切。读取即清空，只返回新内容。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/aif/msg', '（没有新的聊天内容）', signal));
    },
  },
  {
    name: 'mc_screenshot',
    description: '截取当前游戏帧并作为图片返回。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal, saveImage }) {
      const { bytes } = await requestBytes(clients, '/ctl/prtsc', {
        timeoutMs: TIMEOUT.screenshot,
        signal,
      });
      const size = pngSize(bytes);
      const text = `当前帧已截取${size ? `：${size.width}×${size.height}` : ''}（PNG，窗口像素坐标系，mc_cursor 与 mouse goto 用的是同一套坐标）`;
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
    description: '鼠标光标现在的位置，mouse goto之后的点击就按这个坐标命中。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async: false,
    validate: validateNoArgs,
    async run(_args, { clients, signal }) {
      return toolText(await snapshot(clients, '/ctl/mouse', '(没有读到光标位置)', signal));
    },
  },
  {
    name: 'mc_control',
    description:
      '把一段输入序列交给游戏。多行或用 `;` 分隔，严格按顺序执行。按键/鼠标这类定时动作是排队的，命令一被接受就返回，结果稍后作为消息送达。含 `type`/`typeEnter` 需要当前有聚焦的文本框，否则整个请求失败、什么都不执行。mouse goto 只在界面开着时生效（世界里转视角用 mc_look）。',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description:
            'mcctl 命令文本，不能为空。常用：`W 500` 按住 W 500ms（默认 50）；`W+Ctrl 100` 同时按住多键；`mouse left|right|mid [ms]`；`mouse move <dx> <dy>` 相对移动（+右 +下）；`mouse goto <x> <y>` 移到窗口像素坐标；`mouse scroll <n>`；`delay <ms> <命令>`；`release` 立刻松开全部；`chat <文本>` 发聊天（`/` 开头当指令）；`type <文本>` 打进聚焦文本框（`\\n` 表示回车）；`typeEnter` 在文本框里回车。按键名不分大小写：A–Z、0–9、F1–F12、SPACE/TAB/ENTER/BACKSPACE/ESC/UP/DOWN/LEFT/RIGHT 等；单次时长与 delay 上限 600000ms。完整语法用 mc_help。',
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
        summary = `已接受 ${actions.length} 个动作：${actions.join(' → ') || '(无)'}\n队列中：${parsed.queued} 个请求，在世界里：${parsed.inWorld}`;
      } catch {
        // 正文不是 JSON（理论上不会）时原样返回。
      }
      return toolText(summary);
    },
  },
  {
    name: 'mc_craft',
    description: '用背包里的材料合成物品。',
    parameters: {
      type: 'object',
      properties: {
        item: {
          type: 'string',
          description: '要合成的物品 ID，命名空间可省略（如 crafting_table 或 minecraft:crafting_table）。',
        },
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 2304,
          description: '要合成的成品数量，默认 1，按整次合成向上取整。',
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
      '把背包里的物品换到快捷栏第 N 格，一次点击完成。只匹配物品 ID 相同的第一堆；被换出的物品回到原格子。',
    parameters: {
      type: 'object',
      properties: {
        item: {
          type: 'string',
          description: '要换到快捷栏的物品 ID，命名空间可省略。',
        },
        slot: {
          type: 'integer',
          minimum: 1,
          maximum: 9,
          description: '目标快捷栏格，1–9，默认 1。',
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
      '在打开着的熔炉/高炉/烟熏炉界面里放入或取出物品，等操作完成再返回。必须先右键打开对应界面；put 只能写 raw 或 fuel，get 可读 raw/fuel/product，产物格不能拆分时会整堆取出。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['put', 'get'],
          description: 'put=放入；get=取出。',
        },
        slot: {
          type: 'string',
          enum: ['raw', 'fuel', 'product'],
          description: 'raw=原料格；fuel=燃料格；product=产物格（仅 get）。',
        },
        item: {
          type: 'string',
          description: 'action=put 时必填；要放入的物品 ID，命名空间可省略。action=get 时不要提供。',
        },
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 6400,
          description: '数量，默认 1。',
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
        if (slot === 'product') throw new McError('action=put 时 slot 只能是 raw/fuel。');
        requireToken(args.item, 'item');
      } else if (args.item !== undefined) {
        throw new McError('action=get 不接受 item。');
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
      '在打开着的箱子/陷阱箱/大箱子/木桶界面里放入或取出物品，等操作完成再返回。必须先右键打开对应界面；只匹配物品 ID 和组件都相同的堆，失败时不会移动任何物品。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['put', 'get'],
          description: 'put=放入箱子；get=从箱子取出。',
        },
        item: {
          type: 'string',
          description: '要放入或取出的物品 ID，命名空间可省略。',
        },
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 6400,
          description: '数量，默认 1。',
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
      '转动视角。yaw 可超出 ±180，pitch 限制在 -90..90；angle 支持 `~` 相对值：90 是绝对值，~0.1 是加 0.1°，~-20 是减 20°，~ 保持不变。',
    parameters: {
      type: 'object',
      properties: {
        axis: {
          type: 'string',
          enum: ['yaw', 'pitch'],
          description: 'yaw=水平转向；pitch=俯仰。',
        },
        angle: {
          type: 'string',
          description: '角度，支持 `~` 相对写法：90、~0.1、~-20、~。',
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
    description: '吃掉或喝掉主手上的可消耗物品。',
    parameters: {
      type: 'object',
      properties: {
        amount: {
          type: 'integer',
          minimum: 1,
          maximum: 2304,
          description: '要消耗的数量，默认 1；不能超过主手这一格的堆叠数。',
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
    description: '用当前主手物品挖掉准星瞄准的方块。',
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
      '把主手上的方块放到准星瞄准的位置，等同按一次右键。但如果没有放置成功会给出原因，推荐用这个代替mc_control右键。',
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
      '右键交互。action=list 扫描附近可右键的方块/实体（radius 默认 15、最大 20）；action=use 交互列表第 index 个；action=block 交互整数坐标上的方块；action=entity 交互实体 id。只用主手当前物品，不自动换物品或走近，不等待服务器打开容器/交易界面；是否点到按原版准星判定。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'use', 'block', 'entity'],
          description:
            'list=扫描附近目标；use=交互列表第 index 个；block=交互坐标上的方块；entity=交互实体。',
        },
        radius: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: '仅 action=list：扫描半径（格），默认 15，最大 20。',
        },
        index: {
          type: 'integer',
          minimum: 1,
          maximum: 4096,
          description:
            '仅 action=use：列表序号，从 1 开始；按最近一次 list 的半径重新扫描，从未 list 过时按 15。',
        },
        x: {
          type: 'integer',
          minimum: -30_000_000,
          maximum: 30_000_000,
          description: '仅 action=block：方块整数 X 坐标。',
        },
        y: {
          type: 'integer',
          minimum: -30_000_000,
          maximum: 30_000_000,
          description: '仅 action=block：方块整数 Y 坐标。',
        },
        z: {
          type: 'integer',
          minimum: -30_000_000,
          maximum: 30_000_000,
          description: '仅 action=block：方块整数 Z 坐标。',
        },
        id: {
          type: 'integer',
          minimum: 1,
          maximum: 2_147_483_647,
          description: '仅 action=entity：列表里的数字实体 ID。',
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
      '执行一条 Baritone 命令（寻路 / 自动采集 / 停止）。等价于聊天框里的 `#<命令>`，但不发聊天包；一次只能一条。命令输出仍在聊天栏，用 mc_chat 读取。',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description:
            '一条 Baritone 命令，不能为空。常用：`goal <x> <y> <z>` 或 `goal ~ ~ ~20`；`goto <x> <y> <z>`；`mine <方块id>`；`stop`；`proc`。完整语法用 mc_help({prefix:"bt"})。',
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
      '读取或修改 Kill Aura：`state` 看当前状态与目标；`on` / `off` / `toggle` 开关（幂等）；`reload` 重新读取 config/killaura.json；`config` 按给出的字段部分更新配置。目标按敌意 / 中立 / 友善有掉落 / 友善无掉落分类，可用 denyTargets 拒绝、alwaysTargetsHigh/Medium/Low/Lowest 四档强制。所有写操作都返回完整状态 JSON。开关状态不持久化，重启游戏后是关闭的。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['state', 'on', 'off', 'toggle', 'reload', 'config'],
          description: 'state=读状态；on/off/toggle=开关；reload=重读配置文件；config=按 config 对象更新配置',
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
        throw new McError('config 只能和 action=config 一起用。');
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
