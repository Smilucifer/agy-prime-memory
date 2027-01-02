// Keep the full transcript in the authorized session index. Only send durable
// evidence to extraction. The fast path accepts short, unquoted declarations
// with a named subject, never free-form text as a permanent instruction.
const veto = /不要记住|不要记录|不用记住|别记下来|别记住|不要存入记忆|不许记住|不要写入记忆|\b(?:do not|don['’]t|never) (?:remember|memorize|save (?:this|it)(?: to memory)?)\b/i;
const edit = /^(?:请|帮我)?(?:把|将)?[^，。？！\n]{0,25}(?:文字|标题|文案|按钮|颜色|文件名|名称|变量名|字号|背景色|文本|图标|标签)\s*(?:改为|改成|换成|改用)/;
// Explicit no-archive instructions apply to the entire interaction. A plain
// "do not remember" is a learning veto and remains distinct from retention.
export function refusesArchive(text) {
  return typeof text==='string' && /(?:不要|不许|别|禁止|不允许)(?:保存|留存|存储|归档|记录)(?:这|本|该|我|任何)?(?:段|轮|次|个)?(?:的)?(?:对话|聊天|会话|消息|问答|谈话|内容)|\b(?:do not|don['’]t|never) (?:save|archive|retain|store|record) (?:this |the )?(?:chat|conversation|message|exchange)\b/i.test(text);
}
export function skipMemory(text) {
  return veto.test(text) || edit.test(text.trim());
}
const oneOff = /(?:这次|本次|这回|这一轮|本轮|这一次|这周先|今天先|仅限今天|本次任务|临时|暂时先|仅本次|先不改|只限今天)|\b(?:just (?:this once|for (?:now|today))|this (?:time|turn) only|for this (?:turn|task) only|temporarily|for this run)\b/i;
const proposal = /(?:建议|可以考虑|不妨|要不要|是否考虑|或许|可以试试|推荐你)|\b(?:I (?:recommend|suggest|propose)|we (?:could|should)|you (?:could|might)|consider using|how about)\b/i;
const qualified = /[?？「」“”"'<>]|假如|如果|比如|举例|例如|可能|或许|不确定|暂定|计划|考虑|打算|不要|不再|暂时|是否|要不要|吗$|\b(?:if|maybe|example|might|possibly|suggest|instead of)\b/i;
const packageTool = /^(?:pnpm|npm|yarn|bun)$/i;
const packageTopic = '包管理器';
const packageRequest = /包管理|依赖安装|安装依赖|装依赖|打包|构建|锁文件|\b(?:pnpm|npm|yarn|bun|package manager|install dependencies|lockfile)\b/i;
const sensitive = /密码|密钥|令牌|凭据|账号|邮箱|电话|私钥|token|secret|password|auth|api.?key/i;

export function projectDecision(sentence) {
  const text = sentence.trim().replace(/[。.!！]+$/, '').trim();
  if (!text || text.length > 100 || skipMemory(text)) return null;
  const correction = /^(.*?)(?:以后|今后)?(?:不再用|不再使用|不用)\s*([\w.+-]+)\s*了?[，,]\s*(?:改用|换成|改为)\s*([\w.+-]+)$/u.exec(text);
  if (correction) {
    const [, topic, old, value] = correction;
    if (!topic && (!packageTool.test(old) || !packageTool.test(value))) return null;
    return projectDecision(topic + '默认使用 ' + value);
  }
  if (qualified.test(text) || oneOff.test(text) ||
      sensitive.test(text) || proposal.test(text) || /[\r\n]/.test(text)) return null;
  const line = text.replace(/^(?:我们|咱们)?(?:这个|本|当前)?(?:项目|仓库|工程)?的?\s*/, '');
  const revoke = /^(?:取消|撤销|清除)\s*([\p{L}][\p{L}\d _-]{0,19}?)\s*(?:的)?(?:默认设置|默认值|默认约定|固定约定)$/u.exec(line);
  if (revoke) return { topic: revoke[1].trim(), withdrawn: true };
  const english = /^use ([\w][\w.+-]{0,17}) as the default ([a-z][a-z -]{0,19}) for this (?:repo|project|repository)$/i.exec(line);
  if (english) return { topic: english[2].trim().toLowerCase(), value: english[1] };
  // An absent subject is only safe if the value has an unambiguous category.
  const migration = /^(.*?)从\s*[\p{L}\d.+_-]+\s*(?:迁到|迁移到|换成|切换到|改为|改用)\s*([\p{L}\d.+_-]+)$/u.exec(line);
  const match = migration || /^(.*?)(?:以后(?:都|统一)?(?:使用|用)|默认(?:使用|用|改为)|统一(?:使用|用)|已经(?:迁到|切换到|换成|改用)|改为|改用)\s*`?([\p{L}\d][\p{L}\d.+_-]{0,30})`?(?:\s*了)?(?:[，,]\s*之前的做法作废)?$/u.exec(line);
  if (!match) return null;
  const value = match[2];
  const topic = match[1].trim().replace(/(?:以后|的)$/, '') || (packageTool.test(value) ? packageTopic : '');
  if (!/^[\p{L}][\p{L}\d _-]{0,19}$/u.test(topic) || /(?:^把|^将|^给|^让|^能否|请|先|帮我|再|不要|可以|不|没|只|之前|曾经|上次|他说|说过)/.test(topic)) return null;
  if (value.length > 18 || /[0-9]{5}/.test(value)) return null;
  // A bare "change X to Y" can amend a known subject, but does not by
  // itself establish a standing convention for future conversations.
  const changeOnly = !migration && /改为|改用/.test(line) && !/默认|以后|已经|统一/.test(line);
  return { topic, value, ...(changeOnly ? { changeOnly: true } : {}) };
}

export function distillPlan(messages, workspace, mode) {
  const evidence = [];
  const decisions = [];
  // Without the original user turn a detached assistant reply is not evidence.
  let omitReply = true;
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    let content = message.content.trim();
    if (!content) continue;
    if (message.role === 'user') {
      // A veto applies to the whole message, including text before the veto.
      omitReply = message.skipDistill || skipMemory(content);
      if (omitReply) continue;
      // Code and quoted conversations must not be interpreted as statements of intent.
      if (!content.includes('```') && !/^\s*>/m.test(content)) {
        const retained = [];
        const latest = new Map();
        const declaration = workspace && mode !== 'chat' && !/[\r\n]/.test(content) &&
          !/(?:示例|例子|举例|例如|比如|假如|如果|转述|引用|他说|她说|[「」“”"<>]|\b(?:if|example|quote)\b)/i.test(content);
        for (const part of content.split(/(?<=[。！？!?；;])|[\r\n]+/u)) {
          const sentence = part.trim();
          if (!sentence) continue;
          if (oneOff.test(sentence) || edit.test(sentence)) { omitReply = true; continue; }
          const decision = declaration && projectDecision(sentence);
          if (decision) {
            latest.set(topicKey(decision.topic), {
              ...decision, timestamp: message.timestamp, messageId: message.id, turn: message.turnIndex,
            });
            omitReply = true;
          } else retained.push(sentence);
        }
        decisions.push(...latest.values());
        if (omitReply) content = retained.join('\n');
      }
    } else if (omitReply || message.skipDistill || proposal.test(content) || oneOff.test(content)) {
      continue;
    }
    if (content) evidence.push({ ...message, content, pmWorkspace: workspace });
  }
  return { evidence, decisions };
}

export function relevantDecision(record, query) {
  const choice = recordChoice(record);
  if (!choice) return true;
  if (choice.withdrawn) return false;
  if (skipMemory(query) || projectDecision(query)) return false;
  if (oneOff.test(query) && !/按.*默认|沿用.*约定|照常|按惯例/.test(query)) return false;
  return topicKey(choice.topic) === packageTopic ? packageRequest.test(query)
    : query.toLowerCase().includes(choice.topic.toLowerCase()) || query.toLowerCase().includes(choice.value.toLowerCase());
}

export function topicKey(topic) {
  const key = topic.trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^(?:package manager|包管理工具|包管理器)$/.test(key)) return packageTopic;
  return key;
}

export function supportsChoice(message, choice) {
  if (message.role !== 'user') return false;
  const text = message.content.toLowerCase();
  const value = choice.value.toLowerCase();
  if (skipMemory(text) || proposal.test(text) || oneOff.test(text) ||
      /[?？]|是否|假如|如果|例如|比如|举例|示例|引用|转述|^\s*>|```|\b(?:if|maybe|example|quote)\b/im.test(text)) return false;
  // Ground the value in an affirmative clause. "We no longer use X"
  // mentions X but provides no evidence that X is the current default.
  return text.split(/[。，,；;！!\r\n]+/u).some(clause => {
    if (edit.test(clause.trim()) ||
        /不用|不再|不要|不想|不能|别用|没用|放弃|弃用|停用|淘汰|不选|不采用|不使用|\b(?:not|never|no longer|don['’]t|avoid|stopped using|instead of)\b/i.test(clause)) return false;
    if (/\p{Script=Han}/u.test(value)) return clause.includes(value);
    return clause.split(/[^a-z0-9_+.-]+/).some(word => word.replace(/\.+$/, '') === value);
  });
}

export function recordChoice(record) {
  if (record.id?.startsWith('mem_decision_') && record.metadata?.pmDecision?.topic) {
    return record.metadata.pmDecision;
  }
  if (record.family !== 'work' || !['project_rule', 'work_fact', 'work_method'].includes(record.type)) return null;
  // Extractors often append an explanation to a declaration. Qualifiers
  // anywhere in the sentence still rule out a project-wide default.
  const content = record.content.trim();
  if (oneOff.test(content) || qualified.test(content) || proposal.test(content) || skipMemory(content)) return null;
  return projectDecision(content.split(/[，,。；;\n]/, 1)[0]);
}

export function decisionText(topic, value) {
  return topic + '默认使用 ' + value + '。' +
    (topicKey(topic) === packageTopic ? '安装依赖时沿用此约定。' : '');
}
