// The board before its first task (#2681): the AIs found on this computer, each with a button that connects it.
export const startCss = `
.fresh p:empty{display:none}
.start-agents{grid-column:2;list-style:none;margin:var(--s3) 0 0;padding:0;border-top:1px solid var(--line)}
.start-agents li{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);padding-block:var(--s2);border-bottom:1px solid var(--line)}
.start-agents li>div{flex:1 1 120px;min-width:0;overflow-wrap:anywhere}
.start-agents strong{display:block;font-weight:600}
.start-state{font-size:var(--text-xs);color:var(--muted)}
`

// Runs inside the page's existing closure, after the Settings script, whose request and lock it shares.
export const startScript = String.raw`
  // The board before its first task lists the AIs found on this computer (#2681). A press asks and connects as the button
  // in Settings does, with the question and the answer in the AI's own row. The list is one node, so a redraw of the
  // board keeps it, and it stays while the board is empty if nothing was connected when the page first asked.
  var startList = document.createElement('ul'); startList.className = 'start-agents'; startList.tabIndex = -1; startList.setAttribute('aria-live', 'polite');
  var startLine = document.createElement('p');
  var startRows = null;
  var isStartAsked = false;
  var hasStartOffer = false;
  var startAsk = null;
  var startBusy = '';
  var startFailures = {};
  function askStartAgents() {
    if (isStartAsked) return;
    isStartAsked = true;
    refreshSettingsAgents();
  }
  agentsRead = function (rows) {
    if (rows) {
      var isFirst = !startRows;
      startRows = rows.filter(function (row) { return row.button; });
      if (isFirst) hasStartOffer = !startRows.some(function (row) { return row.button === 'remove'; });
    } else isStartAsked = false;
    drawStartAgents(!rows && !startRows);
  };
  function drawStartAgents(isFailed) {
    var active = document.activeElement;
    var kept = active && active.getAttribute && active.getAttribute('data-start-agent');
    var rows = startRows || [];
    var connected = rows.filter(function (row) { return row.button === 'remove'; });
    startLine.textContent = isFailed ? w('pgStartAny') : !startRows ? '' : !rows.length ? w('pgNoAgents')
      : hasStartOffer ? w('pgConnectHere') : w('pgStartIn', connected.map(function (row) { return row.name; }).join(' / '));
    startList.textContent = '';
    startList.hidden = !hasStartOffer || !rows.length;
    if (startList.hidden) return;
    rows.forEach(function (row) {
      var isOpen = row.button === 'setup';
      var ask = isOpen && startAsk && startAsk.agent === row.agent ? startAsk : null;
      var failure = isOpen && startFailures[row.agent];
      var name = el('strong', '', row.name);
      var state = el('span', 'start-state', ask ? ask.note : startBusy === row.agent ? w('pressPending') : failure ? w('pgConnectFailed') : row.state);
      var acts = el('span', 'acts');
      var act = function (part, label, press) {
        var one = button(label, press);
        one.setAttribute('aria-label', label + ' ' + row.name);
        one.setAttribute('data-start-agent', part + ':' + row.agent);
        add(acts, one);
      };
      if (ask) {
        act('yes', w('settingsAgentConfirm'), function () { connectStartAgent(row.agent); });
        act('no', w('settingsAgentCancel'), function () { startAsk = null; drawStartAgents(); focusStart('setup:' + row.agent); });
      } else if (isOpen && startBusy !== row.agent) {
        if (failure) act('why', w('pgConnectWhy'), function () { openSettings(); settingsSay(failure, true); });
        act('setup', w('settingsAgentSetup'), function () { previewStartAgent(row.agent); });
      }
      add(startList, add(el('li'), agentMark(row.agent), add(el('div'), name, state), acts));
    });
    if (kept) focusStart(kept);
  }
  // Back to the pressed row, unless the person has moved on to something else meanwhile.
  function focusStart(part) {
    var active = document.activeElement;
    if (active && active !== document.body && active !== startList && !startList.contains(active)) return;
    (startList.querySelector('[data-start-agent="' + part + '"]') || startList.querySelector('button') || startList).focus({ preventScroll: true });
  }
  function previewStartAgent(agent) {
    if (settingsAgentPending) return;
    settingsAgentPending = true;
    delete startFailures[agent];
    startAsk = null;
    startBusy = agent;
    drawStartAgents();
    call('/api/agents?agent=' + encodeURIComponent(agent) + '&action=setup').then(function (data) {
      if (data.ok) startAsk = { agent: agent, note: data.note };
      else startFailures[agent] = data.note || w('pressFailed');
    }, function () { startFailures[agent] = w('pressFailed'); }).finally(function () {
      settingsAgentPending = false;
      startBusy = '';
      drawStartAgents();
      focusStart((startAsk ? 'yes:' : 'setup:') + agent);
    });
  }
  function connectStartAgent(agent) {
    if (settingsAgentPending) return;
    settingsAgentPending = true;
    startAsk = null;
    startBusy = agent;
    drawStartAgents();
    call('/api/agents/setup', { agent: agent }).then(function (data) {
      if (!data.ok) startFailures[agent] = data.note || w('pressFailed');
    }, function () { startFailures[agent] = w('pressFailed'); }).finally(function () {
      settingsAgentPending = false;
      startBusy = '';
      refreshSettingsAgents().then(function () { focusStart('setup:' + agent); });
    });
  }
`
