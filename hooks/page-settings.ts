import type { SettingsLang } from './board-settings'
import type { Strings } from './i18n'
import { themeControls } from './page-look'

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')

export const settingsToggle = (s: Strings): string => `<button type="button" class="icon-btn" id="settings-toggle" data-local data-settings-toggle aria-haspopup="dialog" aria-expanded="false" aria-controls="settings" aria-label="${esc(s.settingsTitle)}" title="${esc(s.settingsTitle)}"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 1.5h3l.5 2 1 .6 2-.6 1.5 2.6-1.5 1.4v1l1.5 1.4-1.5 2.6-2-.6-1 .6-.5 2h-3l-.5-2-1-.6-2 .6L1.5 10 3 8.5v-1L1.5 6 3 3.5l2 .6 1-.6z"/><circle cx="8" cy="8" r="2.2"/></svg><span>${esc(s.settingsTitle)}</span></button>`

export const settingsPanel = (s: Strings, language: SettingsLang, isLan = false, isLangOverridden = false): string =>
  `<div id="settings" class="settings-overlay" data-lan="${isLan}" role="dialog" aria-modal="true" aria-labelledby="settings-title" hidden><div class="settings-panel">` +
  `<div class="settings-head"><h2 id="settings-title">${esc(s.settingsTitle)}</h2><button type="button" class="icon-btn" id="settings-close" data-local aria-label="${esc(s.settingsClose)}"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>` +
  // The AIs come first: connecting one is what a person opens Settings for (#2683).
  `<section id="settings-agents"><h3 id="settings-agents-title">${esc(s.settingsAgents)}</h3><ul id="settings-agent-list" aria-labelledby="settings-agents-title"></ul>` +
  (isLan ? '' : `<div id="settings-agent-ask" role="group" tabindex="-1" aria-labelledby="settings-agent-question"><p id="settings-agent-question" role="status"></p><div id="settings-agent-confirm" class="settings-choices" hidden><button type="button" id="settings-agent-yes" aria-describedby="settings-agent-question">${esc(s.settingsAgentConfirm)}</button><button type="button" id="settings-agent-cancel">${esc(s.settingsAgentCancel)}</button></div></div>`) + `</section>` +
  `<section><h3><label for="settings-lang">${esc(s.settingsLanguage)}</label></h3><select id="settings-lang" data-local>` +
  (['auto', 'en', 'zh-TW', 'zh-CN'] as const).map(lang => `<option value="${lang}"${language === lang ? ' selected' : ''}>${esc(lang === 'auto' ? s.settingsAutomatic : lang === 'en' ? s.settingsEnglish : lang === 'zh-TW' ? s.settingsTraditional : s.settingsSimplified)}</option>`).join('') +
  `</select>${isLangOverridden ? `<p class="settings-label" id="settings-lang-override">${esc(s.settingsLanguageOverridden)}</p>` : ''}</section><section><h3>${esc(s.themeMenu)}</h3>${themeControls(s)}</section>` +
  `<section class="settings-row" id="settings-notifications"><h3>${esc(s.settingsNotifications)}</h3><button type="button" class="settings-switch" id="settings-notify" data-local role="switch" aria-checked="false" aria-label="${esc(s.settingsNotifications)}">${esc(s.settingsOff)}</button></section>` +
  (isLan ? '' : `<section class="settings-row" id="settings-approvals"><h3>${esc(s.settingsApprovals)}</h3><button type="button" class="settings-switch" id="settings-approvals-toggle" role="switch" aria-checked="true" aria-label="${esc(s.settingsApprovals)}">${esc(s.settingsOn)}</button></section>`) +
  (isLan ? '' : `<section class="settings-row" id="settings-version-check"><h3>${esc(s.settingsVersionCheck)}</h3><button type="button" class="settings-switch" id="settings-version-check-toggle" role="switch" aria-checked="true" aria-label="${esc(s.settingsVersionCheck)}">${esc(s.settingsOn)}</button></section>`) +
  `<p id="settings-result" role="status" aria-live="polite" aria-atomic="true"></p></div></div>`

export const settingsCss = `
.settings-overlay{position:fixed;inset:0;z-index:40;display:grid;place-items:center;padding:16px;background:var(--scrim)}
.settings-panel{width:100%;max-width:420px;max-height:calc(100dvh - 32px);overflow-y:auto;min-width:0;background:var(--ground);border:1px solid var(--line-strong);border-radius:var(--radius-m);padding:var(--s4)}
.settings-head{display:flex;align-items:center;justify-content:space-between;gap:var(--s2)}
.settings-head h2{margin:0;font-size:var(--text-lg)}
.settings-panel h3{margin:0 0 var(--s2);font-size:var(--text-sm)}
.settings-panel section{padding-block:var(--s4);border-bottom:1px solid var(--line)}
.settings-panel button,.settings-panel select{min-width:48px;min-height:48px;max-width:100%;font:inherit}
.settings-panel select{width:100%;padding:0 var(--s2);background:var(--surface);color:var(--ink);border:1px solid var(--btn-line);border-radius:var(--radius-s)}
.settings-choices{display:flex;flex-wrap:wrap;gap:var(--s2)}
.settings-choices button{display:flex;align-items:center;gap:var(--s2);padding:var(--s2) var(--s3);background:var(--surface);border:1px solid var(--btn-line);border-radius:var(--radius-s);cursor:pointer}
.settings-choices button[aria-checked="true"]{background:var(--current);border-color:var(--ink)}
.settings-row{display:flex;align-items:center;justify-content:space-between;gap:var(--s3)}
.settings-row[hidden]{display:none}
.settings-panel .settings-row h3{margin:0;min-width:0;overflow-wrap:anywhere}
.settings-switch{position:relative;flex:none;display:inline-flex;align-items:center;gap:var(--s2);padding:0;border:0;background:none;color:var(--ink);cursor:pointer}
.settings-panel .settings-switch{min-width:76px}
button.settings-switch::before{content:"";box-sizing:border-box;width:40px;height:24px;border:1px solid var(--btn-line);border-radius:var(--radius-round);background:var(--surface)}
.settings-switch::after{content:"";box-sizing:border-box;position:absolute;left:4px;top:50%;width:16px;height:16px;margin-top:-8px;border:8px solid var(--btn-line);border-radius:var(--radius-round)}
.settings-switch[aria-checked="true"]::before{background:var(--ink);border-color:var(--ink)}
.settings-switch[aria-checked="true"]::after{left:20px;border-color:var(--surface)}
.settings-switch:disabled{cursor:default;color:var(--muted)}
.settings-switch:disabled::before,.settings-switch:disabled::after{opacity:.5}
@media (forced-colors:active){.settings-switch[aria-checked="true"]::before{background:Highlight;border-color:Highlight}.settings-switch[aria-checked="true"]::after{border-color:HighlightText}.settings-switch::before,.settings-switch::after{forced-color-adjust:none}}
.settings-label{margin:var(--s3) 0 var(--s2);color:var(--muted)}
#settings-result{position:sticky;bottom:calc(-1*var(--s4));margin:0 0 calc(-1*var(--s4));padding-block:var(--s3);min-height:1.5em;background:var(--ground)}
#settings-result:empty{padding-block:0}
#settings-result.alert{color:var(--alert)}
#settings-agent-list{list-style:none;padding:0;margin:0}
.settings-agent{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--s1) var(--s2);align-items:center;padding-block:var(--s2)}
.settings-agent-name,.settings-agent-state{display:block;overflow-wrap:anywhere}
.settings-agent-state{font-size:var(--text-xs);color:var(--muted)}
.settings-agent button{padding:var(--s1) var(--s2);background:var(--surface);color:var(--ink);border:1px solid var(--btn-line);border-radius:var(--radius-s);cursor:pointer}
.settings-agent-note{grid-column:1/-1;margin:0;font-size:var(--text-xs);overflow-wrap:anywhere;color:var(--muted)}
#settings-agent-question{overflow-wrap:anywhere}
#settings-agent-question:empty{margin:0}
`

// Runs inside the page's existing closure, sharing its authenticated calls and card model.
export const settingsScript = String.raw`
  var settings = document.getElementById('settings');
  var isLan = settings.getAttribute('data-lan') === 'true';
  var settingsButton = document.getElementById('settings-toggle');
  var settingsResult = document.getElementById('settings-result');
  var settingsLanguage = document.getElementById('settings-lang');
  var languageKept = settingsLanguage.value || 'auto';
  var notifyButton = document.getElementById('settings-notify');
  var notificationType = typeof Notification === 'function' && typeof Notification.requestPermission === 'function' && (!isLan || window.isSecureContext !== false) ? Notification : null;
  var notificationsOn = false;
  var permissionAsked = false;
  // A switch is not disabled while its press is under way: a disabled button loses the keyboard's place (#2683).
  var isPermissionPending = false;
  var notified = new Set();
  var notificationModel = null;
  var waitingWords = new Set();
  try {
    notificationsOn = localStorage.getItem('agent-board.notifications') === 'on';
    permissionAsked = localStorage.getItem('agent-board.notification-permission') === 'asked';
    var seen = JSON.parse(localStorage.getItem('agent-board.notified') || '[]');
    if (Array.isArray(seen)) seen.forEach(function (key) { if (typeof key === 'string') notified.add(key); });
  } catch (error) {}
  // The line says that the AIs could not be read; the next answer takes it away.
  var isReadLine = false;
  function settingsSay(text, isError) {
    isReadLine = false;
    settingsResult.textContent = text;
    settingsResult.className = isError ? 'alert' : '';
  }
  var settingsBack = null, settingsOpenedAt = 0, settingsAskedAt = 0, settingsPress = null;
  // back finds the place the keyboard returns to when Settings closes; without one, or when it finds none, that is the gear.
  function openSettings(back) {
    settingsBack = back || null;
    settingsOpenedAt = Date.now();
    settings.hidden = false;
    settingsButton.setAttribute('aria-expanded', 'true');
    document.getElementById('shell').inert = true;
    document.getElementById('settings-close').focus();
    refreshSettingsAgents();
  }
  function closeSettings() {
    dropSettingsQuestion();
    // What was said has been seen; what a setup says after this waits for the next opening.
    settingsSay('');
    settings.hidden = true;
    settingsButton.setAttribute('aria-expanded', 'false');
    document.getElementById('shell').inert = false;
    (settingsBack && settingsBack() || settingsButton).focus();
    settingsBack = null;
  }
  settingsButton.addEventListener('click', function () { openSettings(); });
  // A click meant for what stood there a moment ago presses nothing: the second one of a double click on the button that
  // opened Settings, and one on Confirm whose button went down as the question came up, however late it is let go. A click
  // that an assistive tool makes without a button going down counts from its own time.
  settings.addEventListener('pointerdown', function (event) { if (event.button === 0 && event.target.id === 'settings-agent-yes') settingsPress = { id: event.pointerId, at: Date.now() }; }, true);
  // A press that turns into a scroll, or is let go elsewhere, makes no click: nothing is left of it.
  ['pointercancel', 'pointerup'].forEach(function (type) {
    document.addEventListener(type, function (event) {
      if (settingsPress && settingsPress.id === event.pointerId && (type === 'pointercancel' || event.target.id !== 'settings-agent-yes')) settingsPress = null;
    }, true);
  });
  settings.addEventListener('click', function (event) {
    var isEarly = event.detail > 1 && Date.now() - settingsOpenedAt < 500;
    if (event.detail > 0 && event.target.id === 'settings-agent-yes') {
      isEarly = isEarly || (settingsPress ? settingsPress.at : Date.now()) - settingsAskedAt < 500;
      settingsPress = null;
      // The press has put the keyboard on Confirm: an Enter that follows it would confirm.
      if (isEarly) document.getElementById('settings-agent-ask').focus();
    }
    if (isEarly) event.stopImmediatePropagation();
  }, true);
  document.getElementById('settings-close').addEventListener('click', closeSettings);
  settings.addEventListener('click', function (event) { if (event.target === settings) closeSettings(); });
  document.addEventListener('keydown', function (event) {
    var active = document.activeElement;
    // An Enter that is held down presses one button: Settings moves the keyboard to the next one by itself, in here and back.
    if (event.key === 'Enter' && event.repeat && active && active.tagName === 'BUTTON') { event.preventDefault(); return; }
    if (settings.hidden) return;
    if (event.key === 'Escape') { event.preventDefault(); closeSettings(); return; }
    if (event.key === 'Tab') {
      var controls = Array.prototype.slice.call(settings.querySelectorAll('button, select')).filter(function (one) { return !one.disabled && !one.closest('[hidden]'); });
      var at = controls.indexOf(active);
      // The question holds the keyboard without being a stop itself: the browser goes on from there.
      if (at < 0 && !(active && active.id === 'settings-agent-ask') || event.shiftKey && at === 0 || !event.shiftKey && at === controls.length - 1) {
        event.preventDefault();
        var next = controls[event.shiftKey ? controls.length - 1 : 0];
        if (next) next.focus();
      }
    }
    if (active && active.getAttribute('role') === 'radio' && ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft'].indexOf(event.key) !== -1) {
      var radios = Array.prototype.slice.call(active.parentNode.querySelectorAll('[role="radio"]'));
      var step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : radios.length - 1;
      var radio = radios[(radios.indexOf(active) + step) % radios.length];
      if (radio) { event.preventDefault(); radio.focus(); radio.click(); }
    }
  });
  document.querySelectorAll('[data-theme-set]').forEach(function (node) {
    node.addEventListener('click', function () { settingsSay(node.getAttribute('data-changed')); });
  });
  var settingsAgentList = document.getElementById('settings-agent-list');
  var settingsAgentConfirm = document.getElementById('settings-agent-confirm');
  // The press whose question is on its way or shown, with the row it was made on. Confirm, Cancel, a close, a newer press
  // and any read that does not hold that same row, a failed one included, end it: an answer that comes for it after that
  // does nothing (#2681).
  var settingsAgentChoice = null;
  function dropSettingsQuestion() {
    settingsAgentChoice = null;
    if (!settingsAgentConfirm) return;
    settingsAgentConfirm.hidden = true;
    document.getElementById('settings-agent-question').textContent = '';
  }
  // Ends the question, and gives the keyboard to that AI's button if it was in there or Cancel was pressed.
  function withdrawSettingsQuestion(isCancel) {
    var active = document.activeElement, agent = settingsAgentChoice && settingsAgentChoice.agent;
    var isInside = isCancel || active && ['settings-agent-ask', 'settings-agent-yes', 'settings-agent-cancel'].indexOf(active.id) !== -1;
    dropSettingsQuestion();
    if (isInside) focusSettingsAgent(agent, false);
  }
  // An AI's button takes the keyboard, or Close where there is none, or none that can take it: a lost board turns them off.
  function focusSettingsAgent(agent, isStill) {
    var button = settingsAgentButtons[agent];
    (button && !button.disabled ? button : document.getElementById('settings-close')).focus({ preventScroll: isStill });
  }
  // What the keyboard is on, by name: a row's button is made again when the rows change.
  function settingsPlace() {
    var active = document.activeElement;
    return active && (active.getAttribute('data-settings-agent') || active.id) || '';
  }
  var settingsAgentButtons = {}, settingsAgentStates = {}, settingsAgentDrawn = '';
  // What makes a row the same row: which state it is in, and not its words, whose "last 5 minutes ago" changes with time.
  function agentRowKey(row) { return JSON.stringify([row.agent, row.name, row.button, row.note, row.facts ? row.facts.reports.kind : row.state]); }
  // A setup or a removal is running: one at a time. Once one has ended, the rows read before it say nothing any more.
  var settingsAgentPending = false, isSettingsAgentsOld = false;
  var settingsAgentRead = 0;
  // The empty board's own list of the AIs (page-start.ts) hears every answer too; null when they could not be read.
  var agentsRead = null;
  function refreshSettingsAgents() {
    var read = ++settingsAgentRead;
    return call('/api/agents').then(function (data) {
      if (read !== settingsAgentRead) return;
      if (!data.ok || !Array.isArray(data.rows)) { settingsReadFailed(data.note); return; }
      isSettingsAgentsOld = false;
      if (agentsRead) agentsRead(data.rows);
      if (isReadLine) settingsSay('');
      var choice = settingsAgentChoice;
      if (choice && !data.rows.some(function (row) { return agentRowKey(row) === choice.row; })) withdrawSettingsQuestion();
      // The same rows are not made again: a click that is on its way to one of their buttons would be lost. Only their state is written.
      var drawn = JSON.stringify(data.rows.map(agentRowKey));
      if (drawn === settingsAgentDrawn) { data.rows.forEach(function (row) { settingsAgentStates[row.agent].textContent = row.state; }); return; }
      settingsAgentDrawn = drawn;
      var active = document.activeElement;
      var focusedAgent = active && active.getAttribute('data-settings-agent');
      settingsAgentList.textContent = '';
      settingsAgentButtons = {}; settingsAgentStates = {};
      data.rows.forEach(function (row) {
        var item = document.createElement('li'); item.className = 'settings-agent';
        var summary = document.createElement('div');
        var name = document.createElement('strong'); name.className = 'settings-agent-name'; name.textContent = row.name;
        var state = settingsAgentStates[row.agent] = document.createElement('span'); state.className = 'settings-agent-state'; state.textContent = row.state;
        summary.appendChild(name); summary.appendChild(state); item.appendChild(summary);
        if (!isLan && (row.button === 'setup' || row.button === 'remove')) {
          var button = document.createElement('button'); button.type = 'button';
          var label = w(row.button === 'setup' ? 'settingsAgentSetup' : 'settingsAgentRemove');
          button.textContent = label; button.setAttribute('aria-label', label + ' ' + row.name);
          button.setAttribute('data-settings-agent', row.agent);
          button.addEventListener('click', function () { previewSettingsAgent(row); });
          settingsAgentButtons[row.agent] = button; item.appendChild(button);
        }
        if (row.note) { var note = document.createElement('p'); note.className = 'settings-agent-note'; note.textContent = row.note; item.appendChild(note); }
        settingsAgentList.appendChild(item);
      });
      if (focusedAgent && !settings.hidden) focusSettingsAgent(focusedAgent, true);
    }, function () { if (read === settingsAgentRead) settingsReadFailed(); });
  }
  // The empty board reads the AIs with Settings closed: the line says a failure only to a person who sees it.
  function settingsReadFailed(note) {
    if (agentsRead) agentsRead(null);
    withdrawSettingsQuestion();
    if (settings.hidden) return;
    settingsSay(note || w('settingsAgentsReadFailed'), true);
    isReadLine = true;
  }
  function previewSettingsAgent(row) {
    if (settingsAgentPending) { settingsSay(w('settingsAgentsBusy'), true); return; }
    dropSettingsQuestion();
    var choice = settingsAgentChoice = { agent: row.agent, button: row.button, row: agentRowKey(row), place: settingsPlace() };
    var asked = function (data) {
      if (settingsAgentChoice !== choice) return;
      if (!data.ok) { dropSettingsQuestion(); settingsSay(data.note || w('pressFailed'), true); return; }
      document.getElementById('settings-agent-question').textContent = data.note;
      settingsAgentConfirm.hidden = false;
      settingsAskedAt = Date.now();
      // The keyboard goes to the question, never to a button of it, and only from where the press left it: a key meant for
      // something else confirms nothing.
      // What an earlier press said keeps the panel's lower edge: the question comes into sight above it.
      var ask = document.getElementById('settings-agent-ask');
      ask.style.scrollMarginBottom = settingsResult.offsetHeight + 'px';
      if (settingsPlace() === choice.place) ask.focus();
    };
    call('/api/agents?agent=' + encodeURIComponent(row.agent) + '&action=' + row.button).then(asked, function () { asked({}); });
  }
  if (!isLan) {
    document.getElementById('settings-agent-cancel').addEventListener('click', function () { withdrawSettingsQuestion(true); });
    document.getElementById('settings-agent-yes').addEventListener('click', function () {
      if (!settingsAgentChoice || settingsAgentPending) return;
      var choice = settingsAgentChoice, openedAt = settingsOpenedAt; settingsAgentPending = true;
      dropSettingsQuestion(); document.getElementById('settings-close').focus();
      call('/api/agents/' + choice.button, { agent: choice.agent }).then(function (data) {
        settingsSay(data.note || w('pressFailed'), !data.ok);
      }, function () { settingsSay(w('pressFailed'), true); }).finally(function () {
        settingsAgentPending = false; isSettingsAgentsOld = true;
        // The keyboard goes on to this AI's button, unless the person has moved it or closed Settings meanwhile.
        refreshSettingsAgents().then(function () { if (!settings.hidden && settingsOpenedAt === openedAt && document.activeElement === document.getElementById('settings-close') && settingsAgentButtons[choice.agent]) settingsAgentButtons[choice.agent].focus(); });
      });
    });
  }
  settingsLanguage.addEventListener('change', function () {
    var lang = settingsLanguage.value;
    settingsLanguage.disabled = true;
    call('/api/language', { lang: lang }).then(function (data) {
      if (!data.ok) { settingsLanguage.value = languageKept; settingsSay(data.note || w('pressFailed'), true); return; }
      languageKept = lang;
      settingsSay(data.note);
      try {
        sessionStorage.setItem('agent-board.settings-changed', data.isOverridden ? 'overridden' : 'language');
        if (data.lockLeft) sessionStorage.setItem('agent-board.settings-lock-left', data.note);
        else sessionStorage.removeItem('agent-board.settings-lock-left');
      } catch (error) { if (data.lockLeft) return; }
      window.location.reload();
    }, function () { settingsLanguage.value = languageKept; settingsSay(w('pressFailed'), true); }).finally(function () { settingsLanguage.disabled = false; });
  });
  try {
    var changed = sessionStorage.getItem('agent-board.settings-changed');
    if (changed) {
      sessionStorage.removeItem('agent-board.settings-changed');
      var lockLeftNote = sessionStorage.getItem('agent-board.settings-lock-left');
      sessionStorage.removeItem('agent-board.settings-lock-left');
      openSettings();
      settingsSay(lockLeftNote || w(changed === 'overridden' ? 'settingsLanguageOverridden' : 'settingsLanguageChanged'));
    }
  } catch (error) {}
  function notificationState() {
    if (!notificationType || notificationType.permission !== 'granted') notificationsOn = false;
    notifyButton.setAttribute('aria-checked', String(notificationsOn));
    notifyButton.textContent = w(notificationsOn ? 'settingsOn' : 'settingsOff');
    try { localStorage.setItem('agent-board.notifications', notificationsOn ? 'on' : 'off'); } catch (error) {}
  }
  // One notice for each key. False when the browser refuses it: the next answer of the board tries again.
  function tell(key, title, body, isQuiet) {
    if (notified.has(key)) return true;
    try {
      if (!isQuiet) {
        var notice = new notificationType(title, { body: body, tag: key });
        notice.onclick = function () { window.focus(); notice.close(); };
      }
      notified.add(key);
      try { localStorage.setItem('agent-board.notified', JSON.stringify(Array.from(notified))); } catch (error) {}
      return true;
    } catch (error) {
      settingsSay(w('settingsUnavailable'), true);
      return false;
    }
  }
  // A question that waits when the switch is turned on, or that comes while the person looks at the board, is told of
  // without a notice. One that waited at the last answer too keeps its session and words when the end of its turn gives
  // it a new id, so it is not new either, also when a message to its session is on its way at that moment.
  function notifyWaiting(model, isTurnedOn) {
    notificationModel = model;
    if (!notificationsOn || !notificationType || notificationType.permission !== 'granted') return;
    var isSeen = isTurnedOn || !document.hidden && document.hasFocus();
    var before = waitingWords;
    var requests = (latestApprovals && latestApprovals.cards) || [];
    waitingWords = new Set();
    (model.asks || []).forEach(function (ask) {
      if (ask.isOwn || ask.receipt && ask.receipt.canHide) return;
      var key = JSON.stringify([ask.agent, ask.questionId || ask.key, ask.text]);
      // A card without a session is told apart by its id: a second notice is better than none.
      var words = JSON.stringify([ask.agent, ask.sessionId || ask.session || key, ask.text]);
      if (ask.isSending && !isSeen) {
        if (before.has(words)) waitingWords.add(words);
        return;
      }
      // Claude's plugin also lists a request that waits a few seconds as a question; the request's own notice is enough.
      var isRequest = ask.native && !ask.native.options.length && requests.some(function (card) {
        return card.agent === (ask.agent || 'claude') && card.session === ask.sessionId;
      });
      if (tell(key, ask.text, agentName(ask.agent), isSeen || isRequest || before.has(words))) waitingWords.add(words);
    });
    // A request to run something waits here for a short time, or at once in the AI's own window when this page is hidden;
    // its note then says so. The notice never holds the command, since the computer may keep notices.
    requests.forEach(function (card) {
      var name = agentName(card.agent);
      var about = card.title === name ? name : name + ' · ' + card.title;
      tell(JSON.stringify(['approval', card.id]), w('approvalHead'), card.state === 'window' ? about + '\n' + card.note : about, isSeen);
    });
  }
  notificationState();
  if (!notificationType) {
    if (isLan) document.getElementById('settings-notifications').hidden = true;
    // Left enabled, like every control that works without the server; a press says why nothing turns on.
    else notifyButton.title = w('settingsUnavailable');
  }
  notifyButton.addEventListener('click', function () {
    if (isPermissionPending) return;
    if (notificationsOn) { notificationsOn = false; notificationState(); settingsSay(w('settingsChanged', w('settingsNotifications'), w('settingsOff'))); return; }
    if (!notificationType) { settingsSay(w('settingsUnavailable'), true); return; }
    isPermissionPending = true;
    var permission;
    if (notificationType.permission === 'default' && !permissionAsked) {
      permissionAsked = true;
      try { localStorage.setItem('agent-board.notification-permission', 'asked'); } catch (error) {}
      try { permission = notificationType.requestPermission(); } catch (error) { permission = Promise.reject(error); }
    } else permission = Promise.resolve(notificationType.permission);
    Promise.resolve(permission).then(function (value) {
      notificationsOn = value === 'granted';
      notificationState();
      settingsSay(value === 'denied' ? w('settingsDenied') : w('settingsChanged', w('settingsNotifications'), w(notificationsOn ? 'settingsOn' : 'settingsOff')), value === 'denied');
      if (notificationModel) notifyWaiting(notificationModel, true);
    }, function () { notificationsOn = false; notificationState(); settingsSay(w('settingsUnavailable'), true); }).finally(function () { isPermissionPending = false; });
  });
`
