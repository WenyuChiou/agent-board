// The board before its first task (#2681): the AIs found on this computer, each with a button that connects it.
export const startCss = `
.fresh p:empty{display:none}
.start-agents{grid-column:2;list-style:none;margin:var(--s3) 0 0;padding:0;border-top:1px solid var(--line)}
.start-agents li{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);padding-block:var(--s2);border-bottom:1px solid var(--line)}
.start-agents li>div{flex:1 1 120px;min-width:0;overflow-wrap:anywhere}
.start-agents strong{display:block;font-weight:600}
.start-state{font-size:var(--text-xs);color:var(--muted)}
`

// Runs inside the page's existing closure, after the Settings script, whose requests and lock it shares.
export const startScript = String.raw`
  // The board before its first task lists the AIs found on this computer while one of them is not set up yet (#2681). A press
  // asks and connects as the button in Settings does, with the question and the answer in the AI's own row. Only the words
  // and the buttons that change are drawn again, so the keyboard keeps its place and a screen reader hears one row.
  var START_LOOK_MS = 1000, START_WAIT_MS = 60000;
  var startLine = document.createElement('p'); startLine.tabIndex = -1; startLine.setAttribute('data-start', 'line');
  var startList = document.createElement('ul'); startList.className = 'start-agents'; startList.hidden = true;
  // The rows as the board last told them, what a press has done to one since then, and each row's own parts on the page.
  var startRows = null, startSteps = {}, startParts = {}, startOrder = '';
  var isStartAsked = false, isStartLate = false;
  function askStartAgents() {
    if (isStartAsked) return;
    isStartAsked = true;
    refreshSettingsAgents();
    // A look that takes long leaves the person with the command meanwhile, not with an empty page.
    setTimeout(function startLookLate() { if (!startRows) { isStartLate = true; drawStartAgents(); } }, START_LOOK_MS);
  }
  agentsRead = function (rows) {
    if (rows) {
      startRows = rows.filter(function (row) { return row.button; });
      startRows.forEach(function (row) {
        var step = startSteps[row.agent];
        if (!step) return;
        // A failure stays until the row changes: files that a setup left half-way read as set up. All else is in the row by now.
        if (step.is === 'failed' && (!step.button || step.button === row.button)) step.button = row.button;
        else if (step.is !== 'busy' && !(step.is === 'ask' && row.button === 'setup')) delete startSteps[row.agent];
      });
    } else { isStartAsked = false; isStartLate = true; }
    drawStartAgents();
  };
  // An AI that was set up in a terminal shows when the person comes back to the page.
  if (typeof window.addEventListener === 'function') window.addEventListener('focus', function () {
    if (startList.parentNode && !settingsAgentPending && !isClosed && document.getElementById('shell').getAttribute('data-empty') === '1') refreshSettingsAgents();
  });
  function drawStartAgents() {
    var active = document.activeElement;
    var held = active && active.getAttribute && active.getAttribute('data-start');
    var rows = startRows || [];
    var joined = rows.filter(function (row) { return row.button === 'remove' && !startSteps[row.agent]; });
    setText(startLine, startWords(joined));
    var order = rows.map(function (row) { return row.agent; }).join(' ');
    if (order !== startOrder) {
      startOrder = order;
      startParts = {};
      startList.textContent = '';
      rows.forEach(function (row) {
        var words = el('span', 'start-state'); words.tabIndex = -1; words.setAttribute('role', 'status'); words.setAttribute('data-start', row.agent);
        var parts = startParts[row.agent] = { words: words, acts: el('span', 'acts'), has: '' };
        add(startList, add(el('li'), agentMark(row.agent), add(el('div'), el('strong', '', row.name), words), parts.acts));
      });
    }
    rows.forEach(function (row) {
      var parts = startParts[row.agent];
      var step = startSteps[row.agent] || {};
      setText(parts.words, step.is === 'failed' ? w('pgConnectFailed') : step.text || row.state);
      var has = startChoices(row, step);
      if (has === parts.has) return;
      parts.has = has;
      parts.acts.textContent = '';
      has.split(' ').forEach(function (name) { if (name) add(parts.acts, startButton(name, row)); });
    });
    startList.hidden = joined.length === rows.length;
    // What had the keyboard is gone: it goes to the row's own words, never to a button that a held Enter would press.
    if (held && (startList.hidden || document.activeElement !== active)) (startList.hidden || !startParts[held] ? startLine : startParts[held].words).focus({ preventScroll: true });
  }
  function startWords(joined) {
    if (!startRows) return isStartLate ? w('pgStartAny') : '';
    if (!startRows.length) return w('pgNoAgents');
    return joined.length ? w('pgStartIn', joined.map(function (row) { return row.name; }).join(' / ')) : w('pgConnectHere');
  }
  function startChoices(row, step) {
    if (step.is === 'ask') return 'yes no';
    if (step.is === 'busy' || step.is === 'done') return '';
    return (step.is === 'failed' ? 'why ' : '') + (row.button === 'setup' ? 'setup' : '');
  }
  function startButton(name, row) {
    var agent = row.agent;
    var label = w({ setup: 'settingsAgentSetup', yes: 'settingsAgentConfirm', no: 'settingsAgentCancel', why: 'pgConnectWhy' }[name]);
    var one = button(label, {
      setup: function () { startCall(agent, '/api/agents?agent=' + encodeURIComponent(agent) + '&action=setup'); },
      yes: function () { startCall(agent, '/api/agents/setup', { agent: agent }); },
      no: function () {
        delete startSteps[agent];
        drawStartAgents();
        var again = startParts[agent].acts.querySelector('button');
        if (again) again.focus({ preventScroll: true });
      },
      why: function () { var why = startSteps[agent].text; openSettings(); settingsSay(why, true); }
    }[name]);
    one.setAttribute('aria-label', label + ' ' + row.name);
    one.setAttribute('data-start', agent);
    return one;
  }
  // The question first, then the setup itself (with a body). One at a time, here and in Settings.
  function startCall(agent, path, body) {
    if (settingsAgentPending) { startSteps[agent] = { is: 'wait', text: w('settingsAgentsBusy') }; drawStartAgents(); return; }
    settingsAgentPending = true;
    startSteps[agent] = { is: 'busy', text: w('pressPending') };
    drawStartAgents();
    var isHolding = true;
    var settle = function (data) {
      if (isClosed) return;
      clearTimeout(waitTimer);
      if (isHolding) settingsAgentPending = isHolding = false;
      Object.keys(startSteps).forEach(function (other) { if (startSteps[other].is === 'wait') delete startSteps[other]; });
      startSteps[agent] = data.ok ? { is: body ? 'done' : 'ask', text: data.note } : { is: 'failed', text: data.note || w('pressFailed'), button: body ? '' : 'setup' };
      drawStartAgents();
      if (body) refreshSettingsAgents();
    };
    // An answer that never comes must not keep these buttons and those in Settings waiting; one that comes late still counts.
    var waitTimer = setTimeout(function startTimedOut() { settle(body ? { note: w('pressTimedOut') } : {}); }, START_WAIT_MS);
    call(path, body).then(settle, function () { settle({}); });
  }
`
