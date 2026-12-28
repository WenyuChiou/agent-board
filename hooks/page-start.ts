// The board before its first task (#2681): the AIs found on this computer, each with a button that goes to its question in Settings.
// The same button stands on a question that can only be copied while its AI is not connected yet (#1893).
export const startCss = `
.fresh p:empty{display:none}
.start-agents{grid-column:2;list-style:none;margin:var(--s3) 0 0;padding:0;border-top:1px solid var(--line)}
.start-agents li{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s2) var(--s3);padding-block:var(--s2);border-bottom:1px solid var(--line)}
.start-agents li>div{flex:1 1 120px;min-width:0;overflow-wrap:anywhere}
.start-agents strong{display:block;font-weight:600}
.start-state{font-size:var(--text-xs);color:var(--muted)}
`

// Runs inside the page's existing closure, after the Settings script, which reads the AIs for both.
export const startScript = String.raw`
  // The board before its first task lists the AIs found on this computer while one of them is not set up yet (#2681). The
  // list says what the board last answered and nothing else: a press goes to that AI's question in Settings, which has the
  // one question, the one wait and the one result.
  var START_LOOK_MS = 1000, START_CACHE_MS = 10000;
  // The AIs whose question cards offer that step. The ones that 0.26.0 leaves as they are keep the paste tag.
  var SETUP_STEP_AGENTS = ['codex', 'grok', 'hermes', 'openclaw', 'antigravity', 'deepseek'];
  var startLine = document.createElement('p'); startLine.tabIndex = -1; startLine.setAttribute('data-start', 'line');
  var startList = document.createElement('ul'); startList.className = 'start-agents'; startList.hidden = true;
  // The AIs that hold a connection now, and the rows of the last answer. The page on the network asks for none.
  var startIds = [], startRows = null, startDrawn = '', startButtons = {}, startStates = {};
  var isStartAsked = isLan, isStartLate = isLan;
  function drawStart(ids) {
    if (ids) startIds = ids;
    var rows = startRows || [];
    var names = startIds.map(agentName).concat(rows.filter(function (row) { return row.button === 'remove'; }).map(function (row) { return row.name; }));
    names = names.filter(function (name, at) { return names.indexOf(name) === at; });
    setText(startLine, names.length ? w('pgStartIn', names.join(' / ')) : startRows ? w(rows.length ? 'pgConnectHere' : 'pgNoAgents') : isStartLate ? w('pgStartAny') : '');
    // The same rows are not drawn again, so the keyboard keeps its place.
    var text = JSON.stringify(rows.map(agentRowKey));
    if (text === startDrawn) { rows.forEach(function (row) { setText(startStates[row.agent], row.state); }); return; }
    startDrawn = text;
    var active = document.activeElement;
    var held = active && active.getAttribute && active.getAttribute('data-start');
    startList.textContent = '';
    startButtons = {}; startStates = {};
    rows.forEach(function (row) {
      var item = add(el('li'), agentMark(row.agent), add(el('div'), el('strong', '', row.name), startStates[row.agent] = el('span', 'start-state', row.state)));
      if (row.button === 'setup') {
        var go = startButtons[row.agent] = navButton(w('settingsAgentSetup'), function () {
          openSettings(function () { return startPlace(row.agent); });
          previewSettingsAgent(row);
        });
        go.className = 'btn';
        go.setAttribute('aria-label', w('settingsAgentSetup') + ' ' + row.name);
        go.setAttribute('data-start', row.agent);
        add(item, go);
      }
      add(startList, item);
    });
    startList.hidden = !Object.keys(startButtons).length;
    var place = held && startPlace(held);
    if (place) place.focus({ preventScroll: true });
  }
  function isStartShown() { return Boolean(startLine.parentNode) && startLine.isConnected !== false; }
  // Where the keyboard goes when an AI's button had it: that AI's button, else the sentence, else nowhere here.
  function startPlace(agent) { return isStartShown() ? startButtons[agent] || startLine : null; }
  function askStartAgents() {
    if (isStartAsked) return;
    isStartAsked = true;
    refreshSettingsAgents();
    // A look that takes long leaves the person with the command meanwhile, not with an empty page.
    setTimeout(function startLookLate() { isStartLate = true; drawStart(); }, START_LOOK_MS);
  }
  // What the last look found, for the cards: a look that failed says nothing, so none of them offers the step then.
  var setupRows = [];
  function setupRow(agent) { return setupRows.find(function (row) { return row.agent === agent && row.button === 'setup'; }); }
  // The question whose step opened Settings: its card's key with its words. Another key takes them along (followNewTitles), and
  // another question that gets this key is not the one the person came from.
  var setupFrom = Object.create(null);
  // The step of one card, or null for a card that never offers it. paintRoute says whether it shows.
  function setupStep(agent, key, words) {
    if (isLan || SETUP_STEP_AGENTS.indexOf(agent) === -1) return null;
    var go = navButton(w('settingsAgentSetup'), function () {
      var row = setupRow(agent);
      if (!row) return;
      setupFrom = Object.create(null);
      setupFrom[key] = words;
      openSettings(function () {
        var at = Object.keys(setupFrom)[0], parts = cardParts[at];
        return parts && parts.words === setupFrom[at] ? setupPlace(parts) : null;
      });
      previewSettingsAgent(row);
    });
    go.className = 'btn setup-step';
    go.setAttribute('aria-label', w('settingsAgentSetup') + ' ' + agentName(agent));
    go.hidden = true;
    return go;
  }
  // Where the keyboard goes when the step had it: the step, and with that gone the panel or the card it stood in.
  function setupPlace(parts) {
    return parts.setupStep && !parts.setupStep.hidden ? parts.setupStep : parts.isInPanel ? document.getElementById('detail-close') : parts.toggle;
  }
  // The tag that says how the answer travels, or the step that does away with it. Neither once the answer has left the card.
  function paintRoute(parts) {
    var isOffered = !!parts.setupStep && !isClosed && !!setupRow(parts.agent);
    var isHeld = !!parts.setupStep && document.activeElement === parts.setupStep;
    if (parts.setupStep) parts.setupStep.hidden = parts.isRouteOver || !isOffered;
    if (parts.routePill) parts.routePill.hidden = parts.isRouteOver || isOffered;
    if (isHeld) setupPlace(parts).focus({ preventScroll: true });
  }
  function paintRoutes() { Object.keys(cardParts).forEach(function (key) { paintRoute(cardParts[key]); }); }
  // The board is asked when a person opens such a card, and not again while its last answer is still the one it would give.
  var setupAskedAt = 0, isSetupUnread = false;
  function askSetupStep(parts) {
    if (!parts.setupStep || !isSetupUnread && Date.now() - setupAskedAt < START_CACHE_MS) return;
    setupAskedAt = Date.now();
    // One press can come here twice: with the panel it opens, and with the box in it.
    isSetupUnread = false;
    refreshSettingsAgents();
  }
  function isSetupStepShown() {
    return Object.keys(cardParts).some(function (key) {
      var parts = cardParts[key];
      // A search takes a card off the page and keeps its parts.
      return !!parts.setupStep && !parts.setupStep.hidden && parts.setupStep.isConnected !== false && parts.toggle.getAttribute('aria-expanded') === 'true';
    });
  }
  if (!isLan) {
    agentsRead = function (rows) {
      if (rows) startRows = rows.filter(function (row) { return row.button; });
      else {
        isStartAsked = false; isStartLate = true;
        // Rows from before a setup or a removal that has ended since would say the opposite: the command stands in for them.
        if (isSettingsAgentsOld) startRows = null;
      }
      drawStart();
      setupRows = rows || [];
      isSetupUnread = !rows;
      paintRoutes();
    };
    // An AI that was set up in a terminal shows when the person comes back to the page. The board keeps an answer for ten
    // seconds, so one more look follows then.
    var startAgain = 0;
    var readStart = function readStart() { if ((isStartShown() || isSetupStepShown()) && !isClosed && !settingsAgentPending) refreshSettingsAgents(); };
    if (typeof window.addEventListener === 'function') window.addEventListener('focus', function () {
      clearTimeout(startAgain);
      readStart();
      startAgain = setTimeout(readStart, START_CACHE_MS);
    });
  }
`
