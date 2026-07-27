/* ============================================================
   RoutineOS — Application Logic
   ============================================================ */

'use strict';

// Polyfill: CanvasRenderingContext2D.roundRect (Safari < 16, older Chrome)
if (typeof CanvasRenderingContext2D !== 'undefined' && !CanvasRenderingContext2D.prototype.roundRect) {
  CanvasRenderingContext2D.prototype.roundRect = function(x, y, w, h, r) {
    if (w < 2 * r) r = w / 2;
    if (h < 2 * r) r = h / 2;
    this.beginPath();
    this.moveTo(x + r, y);
    this.arcTo(x + w, y, x + w, y + h, r);
    this.arcTo(x + w, y + h, x, y + h, r);
    this.arcTo(x, y + h, x, y, r);
    this.arcTo(x, y, x + w, y, r);
    this.closePath();
    return this;
  };
}

// ============================================================
// STORAGE ENGINE
// ============================================================

const Storage = {
  get(key, fallback = null) {
    try {
      const v = localStorage.getItem('routineos_' + key);
      return v ? JSON.parse(v) : fallback;
    } catch { return fallback; }
  },
  set(key, val) {
    try { localStorage.setItem('routineos_' + key, JSON.stringify(val)); } catch {}
  },
  remove(key) {
    try { localStorage.removeItem('routineos_' + key); } catch {}
  }
};

// ============================================================
// BRASILIA TIME UTILITIES (UTC-3)
// ============================================================

const BRT = {
  // Returns a Date object representing current time, but
  // with the date components matching Brasília (UTC-3)
  now() {
    return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  },
  // Returns "YYYY-MM-DD" for Brasília today
  todayStr() {
    const d = this.now();
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  },
  // Format: HH:MM:SS
  timeStr(d) {
    d = d || this.now();
    return String(d.getHours()).padStart(2, '0') + ':' +
      String(d.getMinutes()).padStart(2, '0') + ':' +
      String(d.getSeconds()).padStart(2, '0');
  },
  // Full date string formatted in PT-BR
  dateLabel(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.toLocaleDateString('pt-BR', {
      weekday: 'long', day: '2-digit', month: 'long', year: 'numeric'
    });
  },
  // Seconds remaining until 23:59:59 today (BRT)
  secondsUntilMidnight() {
    const n = this.now();
    const end = new Date(n);
    end.setHours(23, 59, 59, 0);
    return Math.max(0, Math.floor((end - n) / 1000));
  },
  // Fraction of day elapsed (0 to 1)
  dayFraction() {
    const n = this.now();
    const totalSecs = 24 * 3600;
    const elapsed = n.getHours() * 3600 + n.getMinutes() * 60 + n.getSeconds();
    return elapsed / totalSecs;
  },
  // ISO timestamp in BRT
  isoNow() {
    return new Date().toLocaleString('sv', { timeZone: 'America/Sao_Paulo' }).replace(' ', 'T');
  }
};

// ============================================================
// DATA STORE
// ============================================================

const DB = {
  // Task templates
  getTemplates() { return Storage.get('templates', []); },
  saveTemplates(t) { Storage.set('templates', t); },

  // Daily entries: { [dateStr]: { tasks: [...], locked: bool, review: {...} } }
  getDays() { return Storage.get('days', {}); },
  saveDays(d) { Storage.set('days', d); },

  // Logs: { [dailyTaskId]: [{action, ts, meta}] }
  getLogs() { return Storage.get('logs', {}); },
  saveLogs(l) { Storage.set('logs', l); },

  // Score history: { [dateStr]: score }
  getScores() { return Storage.get('scores', {}); },
  saveScores(s) { Storage.set('scores', s); },

  // App state
  getState() { return Storage.get('state', { theme: 'dark', lastReviewDate: null }); },
  saveState(s) { Storage.set('state', s); },

  // ---- Helpers ----

  getOrCreateDay(dateStr) {
    const days = this.getDays();
    if (!days[dateStr]) {
      days[dateStr] = { tasks: [], locked: false, review: null };
      // Auto-populate from templates
      const templates = this.getTemplates();
      if (templates.length > 0) {
        days[dateStr].tasks = templates.map(tpl => ({
          id: 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          name: tpl.name,
          category: tpl.category,
          description: tpl.description || '',
          priority: tpl.priority || 'medium',
          completed: false,
          completedAt: null,
          locked: false,
          fromTemplate: tpl.id,
          createdAt: BRT.isoNow()
        }));
      }
    }
    return days;
  },

  addLog(dailyTaskId, action, meta = {}) {
    const logs = this.getLogs();
    if (!logs[dailyTaskId]) logs[dailyTaskId] = [];
    logs[dailyTaskId].push({ action, ts: BRT.isoNow(), meta });
    this.saveLogs(logs);
  },

  lockDay(dateStr) {
    const days = this.getDays();
    if (days[dateStr]) {
      days[dateStr].locked = true;
      days[dateStr].tasks.forEach(t => t.locked = true);
      this.saveDays(days);
    }
  },

  // Lock all days before today
  lockPastDays() {
    const today = BRT.todayStr();
    const days = this.getDays();
    let changed = false;
    Object.keys(days).forEach(d => {
      if (d < today && !days[d].locked) {
        days[d].locked = true;
        days[d].tasks.forEach(t => t.locked = true);
        changed = true;
      }
    });
    if (changed) this.saveDays(days);
  }
};

// ============================================================
// DISCIPLINE SCORE ENGINE
// ============================================================

const ScoreEngine = {
  compute(tasks, dateStr) {
    if (!tasks || tasks.length === 0) return 0;

    const total = tasks.length;
    const done = tasks.filter(t => t.completed).length;
    const rate = done / total;

    // 50 pts: completion rate
    const completionPts = Math.round(rate * 50);

    // 20 pts: timing quality (tasks spread throughout the day, not all at end)
    const completedTasks = tasks.filter(t => t.completed && t.completedAt);
    let timingPts = 0;
    if (completedTasks.length > 0) {
      // Parse completion times
      const times = completedTasks.map(t => {
        const d = new Date(t.completedAt);
        const brtStr = d.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' });
        const brt = new Date(brtStr);
        return brt.getHours() * 60 + brt.getMinutes();
      });
      // avg hour of completion
      const avg = times.reduce((a, b) => a + b, 0) / times.length;
      // ideal: around 14:00 (840 min), worst: after 23:00 (1380 min)
      // scale from 840 (best=20) to 1380 (worst=0)
      const normalized = Math.max(0, Math.min(1, 1 - (avg - 480) / 900));
      timingPts = Math.round(normalized * 20);
    }

    // 20 pts: streak (computed separately, pass 0 here and add after)
    // We won't add streak here to avoid circular dependency
    // Instead return base score and let caller add streak bonus

    // -10 pts: uncompleted critical tasks
    const criticalMissed = tasks.filter(t => !t.completed && t.priority === 'critical').length;
    const criticalPenalty = Math.min(10, criticalMissed * 5);

    const score = Math.max(0, Math.min(100,
      completionPts + timingPts - criticalPenalty
    ));

    return score;
  },

  computeWithStreak(tasks, streak) {
    const base = this.compute(tasks);
    const streakBonus = Math.min(20, Math.floor(streak * 2));
    return Math.min(100, base + streakBonus);
  },

  getLabel(score) {
    if (score >= 90) return { text: 'Excepcional! 🏆', cls: 'score-excellent' };
    if (score >= 75) return { text: 'Muito bom! 💪', cls: 'score-good' };
    if (score >= 50) return { text: 'Razoável 👍', cls: 'score-ok' };
    if (score >= 25) return { text: 'Pode melhorar ⚠️', cls: 'score-bad' };
    return { text: 'Precisa melhorar ❌', cls: 'score-bad' };
  }
};

// ============================================================
// STREAK ENGINE
// ============================================================

const StreakEngine = {
  // A "productive day" = at least 50% completion
  isProductive(tasks) {
    if (!tasks || tasks.length === 0) return false;
    const rate = tasks.filter(t => t.completed).length / tasks.length;
    return rate >= 0.5;
  },

  compute(days, today) {
    const sortedDates = Object.keys(days)
      .filter(d => d <= today)
      .sort()
      .reverse();

    let current = 0;
    let best = 0;
    let prev = null;

    for (const d of sortedDates) {
      if (d === today) {
        // today may not be done yet, skip for streak calc
        continue;
      }
      const productive = this.isProductive(days[d].tasks);
      if (productive) {
        if (prev === null || this.isNextDay(d, prev)) {
          current++;
          best = Math.max(best, current);
        } else {
          break;
        }
        prev = d;
      } else {
        break;
      }
    }
    return { current, best };
  },

  isNextDay(d1, d2) {
    // d1 is older date, d2 is newer date (d2 = day after d1)
    const date1 = new Date(d1 + 'T12:00:00');
    const date2 = new Date(d2 + 'T12:00:00');
    const diff = (date2 - date1) / (1000 * 60 * 60 * 24);
    return diff === 1;
  }
};

// ============================================================
// REVIEW GENERATOR
// ============================================================

const ReviewEngine = {
  generate(dateStr, days, allScores) {
    const day = days[dateStr];
    if (!day) return null;

    const tasks = day.tasks;
    const done = tasks.filter(t => t.completed).length;
    const notDone = tasks.length - done;
    const rate = tasks.length > 0 ? Math.round(done / tasks.length * 100) : 0;

    // Category analysis
    const cats = {};
    tasks.forEach(t => {
      if (!cats[t.category]) cats[t.category] = { done: 0, total: 0 };
      cats[t.category].total++;
      if (t.completed) cats[t.category].done++;
    });

    const catRates = Object.entries(cats)
      .map(([name, s]) => ({ name, rate: s.total > 0 ? s.done / s.total : 0 }))
      .sort((a, b) => b.rate - a.rate);

    const bestCat = catRates[0]?.name || '—';
    const worstCat = catRates[catRates.length - 1]?.name || '—';

    // Comparison with last 7 days
    const prevDates = Object.keys(days)
      .filter(d => d < dateStr)
      .sort()
      .slice(-7);

    let avg7 = null;
    if (prevDates.length > 0) {
      const rates7 = prevDates.map(d => {
        const t = days[d].tasks;
        return t.length > 0 ? t.filter(x => x.completed).length / t.length * 100 : 0;
      });
      avg7 = Math.round(rates7.reduce((a, b) => a + b, 0) / rates7.length);
    }

    const score = allScores[dateStr] || 0;

    // Motivational message
    const message = this.motivationalMessage(rate, avg7, bestCat, worstCat, score);

    // Emoji
    const emoji = rate >= 80 ? '🏆' : rate >= 60 ? '💪' : rate >= 40 ? '📈' : '🌱';

    return { dateStr, done, notDone, rate, bestCat, worstCat, avg7, score, message, emoji };
  },

  motivationalMessage(rate, avg7, bestCat, worstCat, score) {
    let comparison = '';
    if (avg7 !== null) {
      if (rate > avg7) comparison = `Seu desempenho foi <strong>superior</strong> à média dos últimos 7 dias (${avg7}%). `;
      else if (rate < avg7) comparison = `Seu desempenho ficou <strong>abaixo</strong> da média dos últimos 7 dias (${avg7}%). `;
      else comparison = `Seu desempenho foi <strong>igual</strong> à média dos últimos 7 dias. `;
    }

    let mood = '';
    if (rate >= 90) mood = 'Dia excepcional! Você está no seu melhor nível. 🚀';
    else if (rate >= 75) mood = 'Excelente trabalho! Manter essa consistência é o segredo do sucesso.';
    else if (rate >= 60) mood = 'Bom desempenho! Cada dia de esforço constrói seu futuro.';
    else if (rate >= 40) mood = 'Você deu o primeiro passo. Amanhã é uma nova oportunidade para superar hoje.';
    else mood = 'Dias difíceis fazem parte da jornada. O importante é não desistir. Amanhã recomeça!';

    const catLine = bestCat !== worstCat
      ? `Sua categoria mais forte foi <strong>${bestCat}</strong> e a mais fraca foi <strong>${worstCat}</strong>.`
      : `Sua categoria principal foi <strong>${bestCat}</strong>.`;

    return `Você concluiu <strong>${rate}%</strong> das suas tarefas. ${comparison}${catLine} ${mood}`;
  }
};

// ============================================================
// APP STATE
// ============================================================

let appState = {
  today: BRT.todayStr(),
  editingTaskId: null,
  deleteTargetId: null,
  filterCategory: '',
  filterPriority: '',
  clockInterval: null,
};

// ============================================================
// CLOCK & COUNTDOWN
// ============================================================

function startClock() {
  function tick() {
    const now = BRT.now();
    const timeStr = BRT.timeStr(now);
    const dateStr = now.toLocaleDateString('pt-BR', {
      weekday: 'long', day: '2-digit', month: 'long', year: 'numeric'
    });

    document.getElementById('clock-time').textContent = timeStr;
    document.getElementById('clock-date').textContent = dateStr;

    // Countdown
    const secs = BRT.secondsUntilMidnight();
    const h = String(Math.floor(secs / 3600)).padStart(2, '0');
    const m = String(Math.floor((secs % 3600) / 60)).padStart(2, '0');
    const s = String(secs % 60).padStart(2, '0');
    document.getElementById('countdown-time').textContent = `${h}:${m}:${s}`;

    // Progress bar (how much of day has passed)
    const frac = BRT.dayFraction();
    const bar = document.getElementById('countdown-bar');
    if (bar) bar.style.width = (frac * 100) + '%';

    // Check if day changed
    const newToday = BRT.todayStr();
    if (newToday !== appState.today) {
      handleDayChange(appState.today, newToday);
      appState.today = newToday;
    }
  }

  tick();
  appState.clockInterval = setInterval(tick, 1000);
}

function handleDayChange(oldDate, newDate) {
  // Lock previous day
  DB.lockDay(oldDate);
  // Generate review for old date
  generateAndShowReview(oldDate);
  // Reload today's tasks
  renderTodayTasks();
  updateQuickStats();
}

// ============================================================
// TODAY'S TASKS
// ============================================================

function getTodayTasks() {
  const days = DB.getDays();
  const today = BRT.todayStr();
  if (!days[today]) return [];

  // Apply filters
  return days[today].tasks.filter(t => {
    const catOk = !appState.filterCategory || t.category === appState.filterCategory;
    const priOk = !appState.filterPriority || t.priority === appState.filterPriority;
    return catOk && priOk;
  });
}

function getAllTodayTasks() {
  const days = DB.getDays();
  const today = BRT.todayStr();
  if (!days[today]) return [];
  return days[today].tasks;
}

function isDayLocked(dateStr) {
  const days = DB.getDays();
  if (!days[dateStr]) return false;
  return days[dateStr].locked || dateStr < BRT.todayStr();
}

function priorityLabel(p) {
  const map = { low: 'Baixa', medium: 'Média', high: 'Alta', critical: 'Crítica' };
  return map[p] || p;
}

function renderTodayTasks() {
  const tasks = getTodayTasks();
  const allTasks = getAllTodayTasks();
  const locked = isDayLocked(BRT.todayStr());
  const list = document.getElementById('task-list');
  const empty = document.getElementById('empty-state');

  // Update lock badge
  const lockBadge = document.getElementById('day-lock-badge');
  if (locked) {
    lockBadge.style.display = '';
  } else {
    lockBadge.style.display = 'none';
  }

  // Progress
  const total = allTasks.length;
  const done = allTasks.filter(t => t.completed).length;
  const rate = total > 0 ? Math.round(done / total * 100) : 0;
  const progressBar = document.getElementById('progress-bar');
  const progressText = document.getElementById('progress-text');
  if (progressBar) progressBar.style.width = rate + '%';
  if (progressText) progressText.textContent = rate + '% concluído';

  // Update category filter
  updateCategoryFilter();

  // Render tasks
  if (tasks.length === 0) {
    empty.style.display = '';
    // Remove all task items
    document.querySelectorAll('.task-item').forEach(el => el.remove());
    return;
  }

  empty.style.display = 'none';

  // Sort: critical first, then by priority, then incomplete first
  const sorted = [...tasks].sort((a, b) => {
    const pOrder = { critical: 0, high: 1, medium: 2, low: 3 };
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    return (pOrder[a.priority] || 3) - (pOrder[b.priority] || 3);
  });

  // Clear existing task items
  document.querySelectorAll('.task-item').forEach(el => el.remove());

  sorted.forEach(task => {
    const el = createTaskElement(task, locked);
    list.appendChild(el);
  });
}

function createTaskElement(task, locked) {
  const el = document.createElement('div');
  el.className = 'task-item' +
    (task.completed ? ' completed' : '') +
    (locked || task.locked ? ' locked' : '');
  el.dataset.id = task.id;
  el.dataset.priority = task.priority;

  const completedTimeStr = task.completedAt
    ? '✓ ' + new Date(task.completedAt).toLocaleTimeString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit', minute: '2-digit'
      })
    : '';

  el.innerHTML = `
    <div class="task-checkbox-wrap">
      <input type="checkbox"
        class="task-checkbox"
        id="chk-${task.id}"
        ${task.completed ? 'checked' : ''}
        ${locked || task.locked ? 'disabled' : ''}
        data-id="${task.id}"
      />
    </div>
    <div class="task-content">
      <div class="task-name">${escHtml(task.name)}</div>
      <div class="task-meta">
        <span class="task-category-badge">${escHtml(task.category)}</span>
        <span class="task-priority-badge ${task.priority}">${priorityLabel(task.priority)}</span>
        ${completedTimeStr ? `<span class="task-time">${completedTimeStr}</span>` : ''}
      </div>
      ${task.description ? `<div class="task-desc">${escHtml(task.description)}</div>` : ''}
    </div>
    ${!locked && !task.locked ? `
    <div class="task-item-actions">
      <button class="task-action-btn edit-btn" data-id="${task.id}" title="Editar">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
          <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
        </svg>
      </button>
      <button class="task-action-btn delete delete-btn" data-id="${task.id}" title="Excluir">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="3 6 5 6 21 6"/>
          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
          <path d="M10 11v6M14 11v6"/>
          <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>
        </svg>
      </button>
    </div>` : ''}
  `;

  // Checkbox event
  const chk = el.querySelector('.task-checkbox');
  if (chk) {
    chk.addEventListener('change', (e) => {
      toggleTask(task.id, e.target.checked);
    });
  }

  // Edit button
  const editBtn = el.querySelector('.edit-btn');
  if (editBtn) {
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditModal(task.id);
    });
  }

  // Delete button
  const delBtn = el.querySelector('.delete-btn');
  if (delBtn) {
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDeleteConfirm(task.id);
    });
  }

  return el;
}

function toggleTask(taskId, completed) {
  const today = BRT.todayStr();
  if (isDayLocked(today)) {
    showToast('⚠️ Dia encerrado! Não é possível alterar tarefas.', 'warning');
    renderTodayTasks();
    return;
  }

  const days = DB.getOrCreateDay(today);
  const task = days[today].tasks.find(t => t.id === taskId);
  if (!task) return;

  const wasCompleted = task.completed;
  task.completed = completed;
  task.completedAt = completed ? BRT.isoNow() : null;
  DB.saveDays(days);

  // Log
  DB.addLog(taskId, completed ? 'completed' : 'uncompleted', {
    at: BRT.isoNow(),
    wasCompleted
  });

  // Recalculate score
  recalculateScore(today);

  renderTodayTasks();
  updateQuickStats();

  if (completed) {
    showToast('✅ Tarefa concluída!', 'success');
  }
}

// ============================================================
// TASK CRUD
// ============================================================

function openAddModal() {
  appState.editingTaskId = null;
  document.getElementById('task-modal-title').textContent = 'Nova Tarefa';
  document.getElementById('task-name').value = '';
  document.getElementById('task-category').value = '';
  document.getElementById('task-description').value = '';
  document.getElementById('task-priority').value = 'medium';
  document.getElementById('apply-today').checked = true;
  updateCategoryDatalist();
  openModal('task-modal-overlay');
}

function openEditModal(taskId) {
  const days = DB.getDays();
  const today = BRT.todayStr();
  const task = days[today]?.tasks.find(t => t.id === taskId);
  if (!task) return;

  appState.editingTaskId = taskId;
  document.getElementById('task-modal-title').textContent = 'Editar Tarefa';
  document.getElementById('task-name').value = task.name;
  document.getElementById('task-category').value = task.category;
  document.getElementById('task-description').value = task.description || '';
  document.getElementById('task-priority').value = task.priority;
  document.getElementById('apply-today').checked = true;
  updateCategoryDatalist();
  openModal('task-modal-overlay');
}

function saveTask() {
  const name = document.getElementById('task-name').value.trim();
  const category = document.getElementById('task-category').value.trim();
  const description = document.getElementById('task-description').value.trim();
  const priority = document.getElementById('task-priority').value;
  const applyTemplate = document.getElementById('apply-template').checked;

  if (!name) { showToast('⚠️ Informe o nome da tarefa.', 'warning'); return; }
  if (!category) { showToast('⚠️ Informe a categoria.', 'warning'); return; }

  const today = BRT.todayStr();
  if (isDayLocked(today)) {
    showToast('⚠️ Dia encerrado! Não é possível adicionar tarefas.', 'warning');
    return;
  }

  const days = DB.getOrCreateDay(today);

  if (appState.editingTaskId) {
    // Edit existing
    const task = days[today].tasks.find(t => t.id === appState.editingTaskId);
    if (task) {
      const old = { ...task };
      task.name = name;
      task.category = category;
      task.description = description;
      task.priority = priority;
      task.updatedAt = BRT.isoNow();
      DB.addLog(task.id, 'edited', { old, new: { name, category, description, priority } });
      showToast('✏️ Tarefa atualizada!', 'success');
    }
  } else {
    // Add new
    const taskId = 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const task = {
      id: taskId,
      name,
      category,
      description,
      priority,
      completed: false,
      completedAt: null,
      locked: false,
      createdAt: BRT.isoNow()
    };
    days[today].tasks.push(task);
    DB.addLog(taskId, 'created', { at: BRT.isoNow() });
    showToast('✅ Tarefa adicionada!', 'success');

    // Save as template if requested
    if (applyTemplate) {
      const templates = DB.getTemplates();
      templates.push({ id: taskId + '_tpl', name, category, description, priority });
      DB.saveTemplates(templates);
    }
  }

  DB.saveDays(days);
  recalculateScore(today);
  closeModal('task-modal-overlay');
  renderTodayTasks();
  updateQuickStats();
  appState.editingTaskId = null;
}

function openDeleteConfirm(taskId) {
  appState.deleteTargetId = taskId;
  openModal('confirm-modal-overlay');
}

function deleteTask() {
  const taskId = appState.deleteTargetId;
  if (!taskId) return;

  const today = BRT.todayStr();
  if (isDayLocked(today)) {
    showToast('⚠️ Dia encerrado! Não é possível excluir tarefas.', 'warning');
    return;
  }

  const days = DB.getDays();
  if (!days[today]) return;

  days[today].tasks = days[today].tasks.filter(t => t.id !== taskId);
  DB.saveDays(days);
  DB.addLog(taskId, 'deleted', { at: BRT.isoNow() });

  closeModal('confirm-modal-overlay');
  recalculateScore(today);
  renderTodayTasks();
  updateQuickStats();
  showToast('🗑️ Tarefa excluída.', 'info');
  appState.deleteTargetId = null;
}

// ============================================================
// SCORE CALCULATION
// ============================================================

function recalculateScore(dateStr) {
  const days = DB.getDays();
  const day = days[dateStr];
  if (!day || day.tasks.length === 0) return;

  const { current: streak } = StreakEngine.compute(days, dateStr);
  const score = ScoreEngine.computeWithStreak(day.tasks, streak);

  const scores = DB.getScores();
  scores[dateStr] = score;
  DB.saveScores(scores);

  return score;
}

function updateQuickStats() {
  const today = BRT.todayStr();
  const allTasks = getAllTodayTasks();
  const done = allTasks.filter(t => t.completed).length;
  const total = allTasks.length;
  const rate = total > 0 ? Math.round(done / total * 100) : 0;

  document.getElementById('done-today').textContent = `${done}/${total}`;
  document.getElementById('rate-today').textContent = rate + '%';

  // Streak
  const days = DB.getDays();
  const { current, best } = StreakEngine.compute(days, today);
  document.getElementById('streak-value').textContent = current;

  // Score
  const scores = DB.getScores();
  const score = scores[today] || 0;
  const scoreEl = document.getElementById('score-value');
  const scoreDesc = document.getElementById('score-desc');

  if (total > 0) {
    scoreEl.textContent = score;
    const lbl = ScoreEngine.getLabel(score);
    scoreDesc.textContent = lbl.text.replace(/<[^>]+>/g, '');
  } else {
    scoreEl.textContent = '--';
    scoreDesc.textContent = 'Complete suas tarefas para calcular';
  }

  // Ring
  const circumference = 2 * Math.PI * 42; // r=42
  const fill = document.getElementById('score-ring-fill');
  if (fill && total > 0) {
    const pct = score / 100;
    fill.style.strokeDasharray = `${pct * circumference} ${circumference}`;
  }
}

// ============================================================
// CATEGORY FILTER
// ============================================================

function updateCategoryFilter() {
  const days = DB.getDays();
  const today = BRT.todayStr();
  const tasks = days[today]?.tasks || [];
  const cats = [...new Set(tasks.map(t => t.category))].sort();

  const select = document.getElementById('filter-category');
  const current = select.value;
  select.innerHTML = '<option value="">Todas as categorias</option>' +
    cats.map(c => `<option value="${escHtml(c)}" ${c === current ? 'selected' : ''}>${escHtml(c)}</option>`).join('');
}

function updateCategoryDatalist() {
  const days = DB.getDays();
  const allCats = new Set();
  Object.values(days).forEach(d => d.tasks.forEach(t => allCats.add(t.category)));
  DB.getTemplates().forEach(t => allCats.add(t.category));

  const dl = document.getElementById('category-suggestions');
  dl.innerHTML = [...allCats].sort()
    .map(c => `<option value="${escHtml(c)}">`)
    .join('');
}

// ============================================================
// HISTORY PAGE
// ============================================================

function renderHistory() {
  const days = DB.getDays();
  const scores = DB.getScores();
  const container = document.getElementById('history-list');

  const sortedDates = Object.keys(days)
    .filter(d => d <= BRT.todayStr())
    .sort()
    .reverse();

  if (sortedDates.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📅</div>
        <div class="empty-title">Nenhum histórico ainda</div>
        <div class="empty-desc">Complete ao menos um dia para ver o histórico</div>
      </div>
    `;
    return;
  }

  container.innerHTML = sortedDates.map(dateStr => {
    const day = days[dateStr];
    const tasks = day.tasks;
    const done = tasks.filter(t => t.completed).length;
    const total = tasks.length;
    const rate = total > 0 ? Math.round(done / total * 100) : 0;
    const score = scores[dateStr] || 0;
    const scoreCls = score >= 80 ? 'score-excellent' : score >= 60 ? 'score-good' : score >= 40 ? 'score-ok' : 'score-bad';
    const isToday = dateStr === BRT.todayStr();

    return `
      <div class="history-day" id="hist-${dateStr}">
        <div class="history-day-header" onclick="toggleHistoryDay('${dateStr}')">
          <div class="history-day-date">${BRT.dateLabel(dateStr)}${isToday ? ' <small style="font-size:11px;color:var(--accent)">(Hoje)</small>' : ''}</div>
          <div class="history-day-stats">
            <div class="history-completion">
              <div class="history-completion-bar">
                <div class="history-completion-fill" style="width:${rate}%; background: ${rate >= 80 ? 'var(--success)' : rate >= 50 ? 'var(--accent)' : 'var(--warning)'}"></div>
              </div>
              <span>${done}/${total} (${rate}%)</span>
            </div>
            <span class="history-score-badge ${scoreCls}">Score: ${score}</span>
          </div>
          <svg class="history-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="6 9 12 15 18 9"/>
          </svg>
        </div>
        <div class="history-day-tasks">
          ${tasks.length === 0
            ? '<p style="color:var(--text-muted);padding:12px 0;font-size:13px">Nenhuma tarefa registrada</p>'
            : tasks.map(t => {
                const completedTime = t.completedAt
                  ? new Date(t.completedAt).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
                  : '';
                return `
                  <div class="history-task-item">
                    <span class="history-task-status">${t.completed ? '✅' : '❌'}</span>
                    <span class="history-task-name">${escHtml(t.name)}</span>
                    <span class="history-task-category">${escHtml(t.category)}</span>
                    <span class="history-task-time">${completedTime}</span>
                  </div>
                `;
              }).join('')
          }
        </div>
      </div>
    `;
  }).join('');
}

function toggleHistoryDay(dateStr) {
  const el = document.getElementById('hist-' + dateStr);
  if (el) el.classList.toggle('expanded');
}

// ============================================================
// STATS PAGE
// ============================================================

function renderStats() {
  const days = DB.getDays();
  const scores = DB.getScores();
  const today = BRT.todayStr();

  // Total completed all time
  let totalDone = 0;
  Object.values(days).forEach(d => {
    totalDone += d.tasks.filter(t => t.completed).length;
  });
  document.getElementById('stat-total').textContent = totalDone;

  // Streak
  const { current: streak, best: bestStreak } = StreakEngine.compute(days, today);
  document.getElementById('stat-best-streak').textContent = bestStreak;
  document.getElementById('streak-value').textContent = streak;

  // Weekly rate (last 7 days)
  const last7 = getLast7DaysRates(days, today);
  const weekRate = last7.length > 0
    ? Math.round(last7.reduce((a, b) => a + b, 0) / last7.length)
    : 0;
  document.getElementById('stat-week-rate').textContent = weekRate + '%';

  // Monthly rate (last 30 days)
  const last30 = getLastNDaysRates(days, today, 30);
  const monthRate = last30.length > 0
    ? Math.round(last30.reduce((a, b) => a + b, 0) / last30.length)
    : 0;
  document.getElementById('stat-month-rate').textContent = monthRate + '%';

  // Charts
  drawWeeklyChart(days, today);
  renderHeatmap(days, scores, today);
  renderCategoryStats(days);
}

function getLast7DaysRates(days, today) {
  const rates = [];
  for (let i = 1; i <= 7; i++) {
    const d = new Date(today + 'T12:00:00');
    d.setDate(d.getDate() - i);
    const ds = d.toISOString().slice(0, 10);
    if (days[ds]) {
      const t = days[ds].tasks;
      rates.push(t.length > 0 ? t.filter(x => x.completed).length / t.length * 100 : 0);
    }
  }
  return rates;
}

function getLastNDaysRates(days, today, n) {
  const rates = [];
  for (let i = 1; i <= n; i++) {
    const d = new Date(today + 'T12:00:00');
    d.setDate(d.getDate() - i);
    const ds = d.toISOString().slice(0, 10);
    if (days[ds]) {
      const t = days[ds].tasks;
      rates.push(t.length > 0 ? t.filter(x => x.completed).length / t.length * 100 : 0);
    }
  }
  return rates;
}

function drawWeeklyChart(days, today) {
  const canvas = document.getElementById('weekly-chart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const textColor = isDark ? '#8888aa' : '#555570';
  const gridColor = isDark ? '#2a2a3d' : '#e0e0ef';
  const barColor = '#6366f1';
  const barColorDone = '#22c55e';

  // Last 7 days
  const labels = [];
  const rates = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today + 'T12:00:00');
    d.setDate(d.getDate() - i);
    const ds = d.toISOString().slice(0, 10);
    labels.push(d.toLocaleDateString('pt-BR', { weekday: 'short' }));
    if (days[ds] && days[ds].tasks.length > 0) {
      const t = days[ds].tasks;
      rates.push(Math.round(t.filter(x => x.completed).length / t.length * 100));
    } else {
      rates.push(0);
    }
  }

  // Canvas setup
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const pad = { top: 20, right: 20, bottom: 40, left: 40 };
  const chartW = W - pad.left - pad.right;
  const chartH = H - pad.top - pad.bottom;

  // Grid lines
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  [0, 25, 50, 75, 100].forEach(val => {
    const y = pad.top + chartH - (val / 100 * chartH);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + chartW, y);
    ctx.stroke();
    ctx.fillStyle = textColor;
    ctx.font = '11px Inter, sans-serif';
    ctx.fillText(val + '%', 0, y + 4);
  });

  // Bars
  const barW = (chartW / 7) * 0.6;
  const barGap = chartW / 7;

  rates.forEach((rate, i) => {
    const x = pad.left + i * barGap + barGap * 0.2;
    const barH = (rate / 100) * chartH;
    const y = pad.top + chartH - barH;

    // Gradient
    const grad = ctx.createLinearGradient(x, y, x, y + barH);
    grad.addColorStop(0, rate >= 75 ? barColorDone : barColor);
    grad.addColorStop(1, rate >= 75 ? '#16a34a' : '#4f52e0');

    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(x, y, barW, barH, [4, 4, 0, 0]);
    ctx.fill();

    // Label
    ctx.fillStyle = textColor;
    ctx.font = '11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(labels[i], x + barW / 2, H - 10);

    if (rate > 0) {
      ctx.fillStyle = isDark ? '#f0f0ff' : '#12121f';
      ctx.font = '11px Inter, sans-serif';
      ctx.fillText(rate + '%', x + barW / 2, y - 4);
    }
  });

  ctx.textAlign = 'left';
}

function renderHeatmap(days, scores, today) {
  const container = document.getElementById('heatmap-container');
  if (!container) return;

  // Generate 52 weeks = ~364 days
  const end = new Date(today + 'T12:00:00');
  const start = new Date(end);
  start.setDate(start.getDate() - 363);
  // Align to start of week (Sunday)
  start.setDate(start.getDate() - start.getDay());

  const weeks = [];
  const cur = new Date(start);

  while (cur <= end) {
    const week = [];
    for (let d = 0; d < 7; d++) {
      const ds = cur.toISOString().slice(0, 10);
      const day = days[ds];
      let level = 0;
      let rate = 0;
      if (day && day.tasks.length > 0) {
        rate = day.tasks.filter(t => t.completed).length / day.tasks.length;
        if (rate > 0) level = 1;
        if (rate >= 0.4) level = 2;
        if (rate >= 0.6) level = 3;
        if (rate >= 0.85) level = 4;
      }
      const isFuture = ds > today;
      week.push({ ds, level: isFuture ? 0 : level, rate: Math.round(rate * 100), isFuture, isToday: ds === today });
      cur.setDate(cur.getDate() + 1);
    }
    weeks.push(week);
  }

  // Render grid
  const grid = document.createElement('div');
  grid.className = 'heatmap-grid';

  weeks.forEach(week => {
    const col = document.createElement('div');
    col.className = 'heatmap-col';
    week.forEach(day => {
      const cell = document.createElement('div');
      cell.className = 'heatmap-cell';
      cell.dataset.level = day.isFuture ? 0 : day.level;
      cell.title = `${day.ds}: ${day.rate}%`;
      if (day.isToday) {
        cell.style.outline = '2px solid var(--accent)';
        cell.style.outlineOffset = '1px';
      }
      col.appendChild(cell);
    });
    grid.appendChild(col);
  });

  container.innerHTML = '';
  container.appendChild(grid);
}

function renderCategoryStats(days) {
  const container = document.getElementById('category-stats');
  const cats = {};

  Object.values(days).forEach(d => {
    d.tasks.forEach(t => {
      if (!cats[t.category]) cats[t.category] = { done: 0, total: 0 };
      cats[t.category].total++;
      if (t.completed) cats[t.category].done++;
    });
  });

  const sorted = Object.entries(cats)
    .map(([name, s]) => ({ name, rate: s.total > 0 ? Math.round(s.done / s.total * 100) : 0, total: s.total, done: s.done }))
    .sort((a, b) => b.rate - a.rate);

  if (sorted.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📊</div>
        <div class="empty-title">Sem dados ainda</div>
      </div>
    `;
    return;
  }

  container.innerHTML = sorted.map(cat => `
    <div class="category-stat-item">
      <div class="category-name">${escHtml(cat.name)}</div>
      <div class="category-bar-wrap">
        <div class="category-bar-fill" style="width: ${cat.rate}%"></div>
      </div>
      <div class="category-pct">${cat.rate}%</div>
    </div>
  `).join('');
}

// ============================================================
// REVIEW MODAL
// ============================================================

function generateAndShowReview(dateStr) {
  const days = DB.getDays();
  const scores = DB.getScores();

  if (!days[dateStr] || days[dateStr].tasks.length === 0) return;

  // Check if already shown
  const state = DB.getState();
  if (state.lastReviewDate === dateStr) return;

  const review = ReviewEngine.generate(dateStr, days, scores);
  if (!review) return;

  showReviewModal(review);

  // Mark as shown
  state.lastReviewDate = dateStr;
  DB.saveState(state);
}

function showReviewModal(review) {
  document.getElementById('review-date').textContent = BRT.dateLabel(review.dateStr);
  document.getElementById('review-emoji').textContent = review.emoji;
  document.getElementById('review-done').textContent = review.done;
  document.getElementById('review-not-done').textContent = review.notDone;
  document.getElementById('review-rate').textContent = review.rate + '%';
  document.getElementById('review-score-val').textContent = review.score;
  document.getElementById('review-best-cat').textContent = review.bestCat;
  document.getElementById('review-worst-cat').textContent = review.worstCat;

  const vs7El = document.getElementById('review-vs7');
  if (review.avg7 !== null) {
    const diff = review.rate - review.avg7;
    vs7El.textContent = (diff >= 0 ? '+' : '') + diff + '% vs. média';
    vs7El.style.color = diff >= 0 ? 'var(--success)' : 'var(--danger)';
  } else {
    vs7El.textContent = 'Primeiro registro';
  }

  document.getElementById('review-msg-text').innerHTML = review.message;

  // Ring
  const circ = 2 * Math.PI * 52;
  const fill = document.getElementById('review-ring-fill');
  if (fill) {
    fill.style.strokeDasharray = `${(review.score / 100) * circ} ${circ}`;
  }

  openModal('review-modal-overlay');
}

function checkAndShowReview() {
  const today = BRT.todayStr();
  const state = DB.getState();

  // If lastReviewDate is before yesterday, try to generate for yesterday
  const yesterday = new Date(today + 'T12:00:00');
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayStr = yesterday.toISOString().slice(0, 10);

  if (state.lastReviewDate !== yesterdayStr) {
    generateAndShowReview(yesterdayStr);
  }
}

// ============================================================
// MODAL HELPERS
// ============================================================

function openModal(id) {
  document.getElementById(id).classList.add('open');
  document.body.style.overflow = 'hidden';
}

function closeModal(id) {
  document.getElementById(id).classList.remove('open');
  document.body.style.overflow = '';
}

// ============================================================
// TOAST
// ============================================================

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('removing');
    setTimeout(() => toast.remove(), 200);
  }, 3000);
}

// ============================================================
// THEME
// ============================================================

function toggleTheme() {
  const html = document.documentElement;
  const current = html.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);

  const state = DB.getState();
  state.theme = next;
  DB.saveState(state);

  // Redraw charts
  if (document.getElementById('page-stats').classList.contains('active')) {
    renderStats();
  }
}

// ============================================================
// NAVIGATION
// ============================================================

function navigateTo(page) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));

  document.getElementById('page-' + page).classList.add('active');
  document.getElementById('nav-' + page).classList.add('active');

  if (page === 'history') renderHistory();
  if (page === 'stats') renderStats();
}

// ============================================================
// UTILITIES
// ============================================================

function escHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// ============================================================
// TEMPLATE MANAGEMENT
// ============================================================

function loadTemplatesForToday() {
  const today = BRT.todayStr();
  if (isDayLocked(today)) {
    showToast('⚠️ Dia encerrado! Não é possível adicionar tarefas.', 'warning');
    return;
  }

  const templates = DB.getTemplates();
  if (templates.length === 0) {
    showToast('📋 Nenhum modelo salvo. Crie tarefas e marque "Salvar como modelo".', 'info');
    return;
  }

  const days = DB.getOrCreateDay(today);
  const existing = days[today].tasks;
  // Find templates not yet added today
  const existingFromTpl = new Set(existing.map(t => t.fromTemplate).filter(Boolean));
  const toAdd = templates.filter(tpl => !existingFromTpl.has(tpl.id));

  if (toAdd.length === 0) {
    showToast('✅ Todos os modelos já estão no dia de hoje.', 'info');
    return;
  }

  toAdd.forEach(tpl => {
    const taskId = 'task_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    existing.push({
      id: taskId,
      name: tpl.name,
      category: tpl.category,
      description: tpl.description || '',
      priority: tpl.priority || 'medium',
      completed: false,
      completedAt: null,
      locked: false,
      fromTemplate: tpl.id,
      createdAt: BRT.isoNow()
    });
    DB.addLog(taskId, 'created_from_template', { templateId: tpl.id });
  });

  DB.saveDays(days);
  recalculateScore(today);
  renderTodayTasks();
  updateQuickStats();
  showToast(`✅ ${toAdd.length} tarefa(s) do modelo carregada(s)!`, 'success');
}

function openTemplateManager() {
  const templates = DB.getTemplates();
  const overlay = document.getElementById('template-modal-overlay');
  const list = document.getElementById('template-list');

  if (templates.length === 0) {
    list.innerHTML = `
      <div class="empty-state" style="padding: 24px">
        <div class="empty-icon">📋</div>
        <div class="empty-title">Nenhum modelo salvo</div>
        <div class="empty-desc">Ao criar uma tarefa, marque "Salvar como modelo" para reutilizá-la todo dia</div>
      </div>
    `;
  } else {
    list.innerHTML = templates.map((tpl, i) => `
      <div class="template-item" data-id="${tpl.id}">
        <div class="template-item-left">
          <span class="task-priority-badge ${tpl.priority}" style="margin-right:6px">${priorityLabel(tpl.priority)}</span>
          <span class="template-name">${escHtml(tpl.name)}</span>
          <span class="task-category-badge" style="margin-left:6px">${escHtml(tpl.category)}</span>
        </div>
        <div class="template-item-actions">
          <button class="task-action-btn delete tpl-delete-btn" data-idx="${i}" title="Excluir modelo">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6"/>
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>
            </svg>
          </button>
        </div>
      </div>
    `).join('');

    // Bind delete buttons
    list.querySelectorAll('.tpl-delete-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.idx);
        const tmpls = DB.getTemplates();
        tmpls.splice(idx, 1);
        DB.saveTemplates(tmpls);
        openTemplateManager(); // re-render
        showToast('🗑️ Modelo excluído.', 'info');
      });
    });
  }

  openModal('template-modal-overlay');
}

// ============================================================
// INITIALIZE
// ============================================================

function initApp() {
  // Load theme
  const state = DB.getState();
  document.documentElement.setAttribute('data-theme', state.theme || 'dark');

  // Lock past days
  DB.lockPastDays();

  // Ensure today's entry exists (auto-loads templates if day is new)
  const today = BRT.todayStr();
  const days = DB.getOrCreateDay(today);
  DB.saveDays(days);

  // Recalculate today's score
  recalculateScore(today);

  // Render today
  renderTodayTasks();
  updateQuickStats();

  // Start clock
  startClock();

  // Check for pending review (opened after midnight)
  checkAndShowReview();

  // Add SVG gradient defs to document
  const svgDefs = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svgDefs.setAttribute('width', '0');
  svgDefs.setAttribute('height', '0');
  svgDefs.style.position = 'absolute';
  svgDefs.innerHTML = `
    <defs>
      <linearGradient id="ringGrad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#6366f1"/>
        <stop offset="100%" stop-color="#22c55e"/>
      </linearGradient>
      <linearGradient id="reviewRingGrad" x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stop-color="#6366f1"/>
        <stop offset="100%" stop-color="#22c55e"/>
      </linearGradient>
    </defs>
  `;
  document.body.insertBefore(svgDefs, document.body.firstChild);

  // EVENT LISTENERS

  // Navigation
  document.getElementById('nav-today').addEventListener('click', () => navigateTo('today'));
  document.getElementById('nav-history').addEventListener('click', () => navigateTo('history'));
  document.getElementById('nav-stats').addEventListener('click', () => navigateTo('stats'));

  // Theme toggle
  document.getElementById('theme-toggle').addEventListener('click', toggleTheme);

  // Add task button
  document.getElementById('add-task-btn').addEventListener('click', openAddModal);

  // Load templates button (injected)
  const loadTplBtn = document.getElementById('load-templates-btn');
  if (loadTplBtn) loadTplBtn.addEventListener('click', loadTemplatesForToday);

  // Manage templates button
  const manageTplBtn = document.getElementById('manage-templates-btn');
  if (manageTplBtn) manageTplBtn.addEventListener('click', openTemplateManager);

  // Template modal close
  const tplClose = document.getElementById('template-modal-close');
  if (tplClose) tplClose.addEventListener('click', () => closeModal('template-modal-overlay'));

  // Task modal
  document.getElementById('task-modal-save').addEventListener('click', saveTask);
  document.getElementById('task-modal-cancel').addEventListener('click', () => closeModal('task-modal-overlay'));
  document.getElementById('task-modal-close').addEventListener('click', () => closeModal('task-modal-overlay'));

  // Delete confirm
  document.getElementById('confirm-delete').addEventListener('click', deleteTask);
  document.getElementById('confirm-cancel').addEventListener('click', () => closeModal('confirm-modal-overlay'));

  // Review modal
  document.getElementById('review-modal-close').addEventListener('click', () => closeModal('review-modal-overlay'));

  // Close modals on overlay click
  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        overlay.classList.remove('open');
        document.body.style.overflow = '';
      }
    });
  });

  // Filters
  document.getElementById('filter-category').addEventListener('change', (e) => {
    appState.filterCategory = e.target.value;
    renderTodayTasks();
  });
  document.getElementById('filter-priority').addEventListener('change', (e) => {
    appState.filterPriority = e.target.value;
    renderTodayTasks();
  });

  // Keyboard shortcut: N = new task
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-overlay.open').forEach(m => {
        m.classList.remove('open');
        document.body.style.overflow = '';
      });
    }
    if (e.key === 'n' && !e.ctrlKey && !e.metaKey && e.target.tagName !== 'INPUT' && e.target.tagName !== 'TEXTAREA') {
      openAddModal();
    }
  });

  console.log('%c RoutineOS iniciado ✓', 'color: #6366f1; font-weight: bold; font-size: 14px;');
  console.log('Data de Brasília:', today);
}

// Run when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}
