// 与本机 Codex 的多轮对话：会话存在 exe 旁的 .chats.json 里。
// 任务执行完成后会把 Codex 的会话 id 关联到任务上，任务详情页可以接着那个会话继续聊。
import fs from 'node:fs';
import crypto from 'node:crypto';
import { runCodexTurn } from './taskRunner.js';

const MAX_CONVERSATIONS = 30;
const MAX_MESSAGES = 200;
const MAX_TEXT = 16 * 1024;
const MAX_TITLE = 60;
const MAX_FOLDERS = 30;
const MAX_FOLDER_NAME = 30;
const newId = () => crypto.randomUUID();

export function createChatStore({ file, workdir, permission, timeoutMs }) {
  let store = load();

  function load() {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved && Array.isArray(saved.conversations)) {
        // 目录是后来加的：旧文件里没有就补上；会话没有 folderId 的归根目录
        if (!Array.isArray(saved.folders)) saved.folders = [];
        for (const conversation of saved.conversations) conversation.folderId = conversation.folderId || '';
        return saved;
      }
    } catch { /* 还没有会话，或者文件损坏：从空白开始 */ }
    return { conversations: [], folders: [] };
  }

  function persist() {
    try {
      fs.writeFileSync(file, JSON.stringify(store, null, 2));
    } catch (error) {
      console.warn(`[LiteFlow Client] 对话没有写入 ${file}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function trim() {
    store.conversations = store.conversations.slice(0, MAX_CONVERSATIONS);
    for (const conversation of store.conversations) {
      if (conversation.messages.length > MAX_MESSAGES) conversation.messages = conversation.messages.slice(-MAX_MESSAGES);
    }
  }

  const get = id => store.conversations.find(item => item.id === id);

  function summary(conversation) {
    const last = conversation.messages[conversation.messages.length - 1];
    return {
      id: conversation.id,
      title: conversation.title,
      taskId: conversation.taskId || '',
      folderId: conversation.folderId || '',
      running: Boolean(conversation.running),
      error: conversation.error || '',
      updatedAt: conversation.updatedAt,
      messageCount: conversation.messages.length,
      lastPreview: (last?.text || '').slice(0, 120)
    };
  }

  const list = () => store.conversations.map(summary);
  const folders = () => store.folders.map(folder => ({ ...folder }));

  // 一条会话的完整内容
  const detail = id => {
    const conversation = get(id);
    return conversation ? { ...conversation, running: Boolean(conversation.running), error: conversation.error || '' } : null;
  };

  // 任务执行完成后调用：把 Codex 的会话 id 和任务关联起来，会话里留一条这个任务的结论。
  // 同一个任务再次执行时追加新一轮的结论
  function linkTask(taskId, threadId, title, conclusion) {
    if (!threadId || !conclusion) return null;
    let conversation = store.conversations.find(item => item.taskId === taskId);
    const now = new Date().toISOString();
    if (!conversation) {
      conversation = { id: `chat_${newId()}`, taskId, threadId, title: (title || '任务会话').slice(0, MAX_TITLE), createdAt: now, updatedAt: now, messages: [], running: false, error: '' };
      store.conversations.unshift(conversation);
    } else {
      conversation.threadId = threadId;
    }
    conversation.messages.push({ role: 'assistant', text: `【任务结论】${conclusion}`.slice(0, MAX_TEXT), at: now });
    trim();
    persist();
    return summary(conversation);
  }

  // 发一条消息：先记下用户的消息立刻返回，Codex 在后台回复，完成后写回会话。
  // 人工接入的会话还没有 Codex 会话 id 时，第一条消息自动带上任务上下文（标题、描述、状态），Codex 知道在聊什么
  function send(chatId, text) {
    const conversation = get(chatId);
    if (!conversation) throw new Error('会话不存在');
    if (conversation.running) throw new Error('上一条还在回复中，等它结束再发');
    const trimmed = String(text || '').trim().slice(0, MAX_TEXT);
    if (!trimmed) throw new Error('消息不能为空');
    const now = new Date().toISOString();
    conversation.messages.push({ role: 'user', text: trimmed, at: now });
    conversation.running = true;
    conversation.error = '';
    conversation.updatedAt = now;
    trim();
    persist();
    const hadThread = Boolean(conversation.threadId);
    const prompt = !hadThread && conversation.context ? `${conversation.context}\n\n【人工接入】${trimmed}` : trimmed;
    runCodexTurn({ prompt, workdir, permission, threadId: conversation.threadId, timeoutMs })
      .then(outcome => {
        conversation.running = false;
        conversation.updatedAt = new Date().toISOString();
        if (outcome.reason === 'exit' && outcome.reply) {
          conversation.threadId = outcome.threadId || conversation.threadId;
          if (!hadThread) conversation.title = conversation.title === '新对话' ? trimmed.slice(0, MAX_TITLE) : conversation.title;
          conversation.messages.push({ role: 'assistant', text: outcome.reply.slice(0, MAX_TEXT), at: conversation.updatedAt });
        } else {
          conversation.error = outcome.error || `没有拿到回复（${outcome.reason === 'timeout' ? '回复超时' : outcome.reason}）`;
        }
        persist();
      })
      .catch(error => {
        conversation.running = false;
        conversation.error = error instanceof Error ? error.message : String(error);
        persist();
      });
    return { id: chatId, running: true };
  }

  // 新开一个会话。人工接入时带上任务上下文（index.js 的 buildChatContext 生成），第一条消息发给 Codex 时会自动附带。
  // folderId：放进哪个目录（空字符串 = 根目录）
  function create(text, { taskId = '', context = '', title = '', folderId = '' } = {}) {
    const now = new Date().toISOString();
    const conversation = { id: `chat_${newId()}`, taskId, threadId: '', folderId: String(folderId || ''), context: String(context || '').slice(0, MAX_TEXT), title: (title || String(text || '').trim().slice(0, MAX_TITLE) || '新对话').slice(0, MAX_TITLE), createdAt: now, updatedAt: now, messages: [], running: false, error: '' };
    store.conversations.unshift(conversation);
    trim();
    persist();
    return conversation.id;
  }

  // ---------- 目录（ZCode 式的会话分组，存在同一个 .chats.json 里） ----------

  function createFolder(name) {
    const trimmed = String(name || '').trim().slice(0, MAX_FOLDER_NAME);
    if (!trimmed) throw new Error('目录名不能为空');
    if (store.folders.some(item => item.name === trimmed)) throw new Error('已有同名目录');
    if (store.folders.length >= MAX_FOLDERS) throw new Error(`目录最多 ${MAX_FOLDERS} 个`);
    const folder = { id: `folder_${newId()}`, name: trimmed, createdAt: new Date().toISOString() };
    store.folders.push(folder);
    persist();
    return folder;
  }

  // 删除目录：里面的会话挪回根目录，不删会话
  function removeFolder(folderId) {
    const index = store.folders.findIndex(item => item.id === folderId);
    if (index === -1) throw new Error('目录不存在');
    store.folders.splice(index, 1);
    for (const conversation of store.conversations) {
      if (conversation.folderId === folderId) conversation.folderId = '';
    }
    persist();
  }

  // 删除一条会话（Codex 还在回复时先不删，避免把回复写进一个已经没了的会话）
  function removeChat(chatId) {
    const conversation = get(chatId);
    if (!conversation) throw new Error('会话不存在');
    if (conversation.running) throw new Error('Codex 正在回复这条会话，等回复结束再删');
    store.conversations = store.conversations.filter(item => item.id !== chatId);
    persist();
  }

  return { list, folders, detail, send, create, linkTask, createFolder, removeFolder, removeChat };
}
