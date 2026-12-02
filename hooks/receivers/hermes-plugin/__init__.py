"""Agent Board's plugin for Hermes Agent (#233): an answer typed on the board reaches an open classic CLI session.

While the session is idle the plugin takes the session's next board message through the board script
(`--mailbox take`) and gives it to Hermes with ctx.inject_message, which an idle classic CLI runs as its next
input. The text asks the model to start its reply with `ACK <nonce>`; that line in the injected turn's reply
settles the board's card (`--mailbox ack`). While a turn runs the answer waits: inject_message would put it in
the CLI's interrupt queue and stop the turn, so the plugin never calls it then. Hermes has no classic CLI in
its TUI and gateway modes, and there the plugin takes nothing.

The plugin also keeps a live record, live/<process id>.json in its own folder, naming the process and its
current session, from start to exit, so the board can tell an open CLI from a closed one.

board.json, next to this file, names the board: {"node", "board", "home", "progress"}. Nothing here reads the
conversation beyond the injected turn's own text and reply.
"""
import atexit
import base64
import json
import logging
import os
import subprocess
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
# The board's lease on a claim (MAILBOX_LEASE_MS); a kept claim goes to the session only well inside it.
LEASE = 30.0
KEEP_MARGIN = 5.0
# A deferred take (the board's store was busy) is asked again a quarter-second later, this many times in a row.
DEFERRED_ASKS = 20
# Every minute each idle session takes, which keeps its mailbox open and takes a message whose claim ran out.
TICK = 60.0
# An injection whose turn never started (Hermes did not run it) stops holding the plugin after this long.
NEVER_STARTED = 600.0
# An owed ACK is asked again until the board's open limit from its take (OPEN_LIMIT_MS), when the board frees the next answer.
OPEN_LIMIT = 1800.0
# The ack codes that are the board's decision (hooks/messaging.ts messageReceipt): asking again cannot change them. Every
# other code (BOARD_NOT_RUNNING, a busy store or lock, OFFLINE, an older board, and INVALID_ID or INVALID_TEXT, which a
# damaged record elsewhere in the store also answers) is asked again.
ACK_ENDS = frozenset({'MESSAGE_DISMISSED', 'MESSAGE_EXPIRED', 'TARGET_MISMATCH', 'CLAIM_REQUIRED', 'RECEIPT_CONFLICT', 'ACK_REQUIRED'})
# Exit waits this long for a take under way: give-back, take and release calls together (5 + 15 + 5 s), with room.
CLOSE_WAIT = 30.0
# An end the board did not save is asked again, this many tries in all, this far apart, inside what is left of CLOSE_WAIT.
END_TRIES = 3
END_GAP = 1.0

_logger = logging.getLogger('agent_board')


def ack_line(text, nonce):
    """The reply's `ACK <nonce>` line, as the board reads it (hooks/receiver.ts ackLine), or None."""
    ack = 'ACK ' + nonce
    for line in str(text).splitlines():
        if line == ack or line.startswith(ack + ' '):
            return ack if len(line) > 200 else line
    return None


def board_call(config):
    """One --mailbox call of the board script: its last JSON line, or None when it failed or took too long."""
    def call(action, session, extra=(), wait=15):
        args = [config['node'], config['board'], '--mailbox', action, '--agent', 'hermes', '--home', config['home'],
                '--progress-file', config['progress'], '--session', session, '--surface', 'CLI', *extra]
        try:
            done = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  timeout=wait, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            return json.loads(done.stdout.decode('utf8').strip().splitlines()[-1]) if done.returncode == 0 else None
        except Exception:
            return None
    return call


class Receiver:
    def __init__(self, ctx, call, folder=HERE, clock=time.monotonic, pid=None, log=None):
        self.ctx, self.call, self.clock = ctx, call, clock
        self.sleep = time.sleep
        self.close_by = None
        self.log = log or _logger.warning
        self.lock = threading.RLock()
        self.session = None
        self.running = False
        self.pending = None   # the injected answer waiting for its turn's ACK
        self.kept = None      # a claim whose give-back failed: {'message', 'session', 'at'}
        self.owed = []        # ACKs the board did not save yet: (pending, line), asked again at each tick
        self.taking = False
        self.taker = None
        self.close_owed = False
        self.idle = threading.Event()
        self.idle.set()
        self.again = False
        self.closed = False
        self.failing = set()
        self.watch = None
        self.mark = None
        self.asks = 0
        self.ask_at = None
        self.tick_at = clock() + TICK
        self.pid = os.getpid() if pid is None else pid
        self.record = os.path.join(folder, 'live', '%d.json' % self.pid)
        self.started = time.time()
        self.write_record()

    # The live record: one file per process, written whole, so a reader never sees half of one.
    def write_record(self):
        try:
            os.makedirs(os.path.dirname(self.record), exist_ok=True)
            temporary = self.record + '.tmp'
            with open(temporary, 'w', encoding='utf8', newline='') as file:
                json.dump({'pid': self.pid, 'session': self.session, 'started': self.started}, file)
            os.replace(temporary, self.record)
        except OSError:
            self.once('RECORD_FAILED')

    def once(self, code):
        if code not in self.failing:
            self.failing.add(code)
            self.log('agent-board: ' + code)

    def cli(self):
        return getattr(getattr(self.ctx, '_manager', None), '_cli_ref', None)

    def switch(self, session):
        """Called with the lock held. A new session drops the old one's pending ACK; its claim goes back in deliver."""
        if isinstance(session, str) and session and session != self.session:
            self.session = session
            self.pending = None
            self.write_record()

    # Hermes's hooks. Each takes the lock, so a turn the hooks report cannot start between the idle check and the injection.
    def on_session_start(self, session_id=None, **_):
        with self.lock:
            self.switch(session_id)

    def on_session_reset(self, session_id=None, **_):
        with self.lock:
            self.switch(session_id)
        self.deliver()

    def pre_llm_call(self, session_id=None, user_message=None, **_):
        with self.lock:
            self.switch(session_id)
            self.running = True
            pending = self.pending
            if pending is not None:
                if pending['nonce'] in str(user_message or ''):
                    pending['started'] = True
                elif pending['started']:
                    self.pending = None  # its turn ended without telling the plugin

    def post_llm_call(self, session_id=None, user_message=None, assistant_response=None, **_):
        with self.lock:
            self.switch(session_id)
            self.running = False
            pending = self.pending
            if pending is not None and pending['session'] == self.session and pending['nonce'] in str(user_message or ''):
                self.pending = None
                line = ack_line(assistant_response or '', pending['nonce'])
                if line is not None:
                    self.owed.append((pending, line))
        self.deliver()

    def settle(self):
        """Saves the owed ACKs. Saved, or a code in ACK_ENDS (logged once): done. Anything else, no answer included, stays
        owed for the next tick, until OPEN_LIMIT from its take: then it is dropped, logged once, with nothing sent."""
        with self.lock:
            owed = list(self.owed)
        done = []
        for one in owed:
            pending, line = one
            if self.clock() - pending['at'] >= OPEN_LIMIT:
                self.once('ACK_DROPPED')
                done.append(one)
                continue
            summary = base64.b64encode(line[len('ACK ' + pending['nonce']):].strip().encode('utf8')).decode('ascii')
            answer = self.call('ack', pending['session'], ['--id', pending['id'], '--nonce', pending['nonce'], *(['--summary-b64', summary] if summary else [])])
            code = answer.get('code') if isinstance(answer, dict) else None
            if isinstance(answer, dict) and answer.get('ok') is True or code in ACK_ENDS:
                if code in ACK_ENDS:
                    self.once('ACK_REFUSED')
                done.append(one)
            else:
                self.once('ACK_FAILED')
        with self.lock:
            self.owed = [one for one in self.owed if not any(one is finished for finished in done)]

    def on_session_end(self, session_id=None, interrupted=False, failed=False, **_):
        with self.lock:
            self.switch(session_id)
            self.running = False
            if self.pending is not None and self.pending['started'] and (interrupted or failed):
                self.pending = None
        self.deliver()

    def holds_kept(self, kept):
        """Whether the board still holds a kept claim for this plugin: same ref and nonce, no error."""
        if self.clock() - kept['at'] >= LEASE - KEEP_MARGIN or self.watch is None:
            return False
        try:
            with open(os.path.join(self.watch, 'messages.json'), encoding='utf8') as file:
                messages = json.load(file).get('messages', [])
        except (OSError, ValueError, AttributeError):
            return False
        message = kept['message']
        return any(isinstance(one, dict) and one.get('id') == message['id'] and one.get('status') == 'uncertain'
                   and one.get('nonce') == message['nonce'] and one.get('ref') == message['ref'] and not one.get('error')
                   for one in messages)

    def give_back(self, session, message):
        answer = self.call('release', session, ['--ref', message['ref']], 5)
        if not (isinstance(answer, dict) and answer.get('ok') is True):
            self.kept = {'message': message, 'session': session, 'at': self.clock()}

    def deliver(self):
        with self.lock:
            if self.taking:
                self.again = True
                return
            if self.closed or self.session is None or self.cli() is None:
                return
            self.taking, self.taker = True, threading.get_ident()
            self.idle.clear()
        try:
            # Owed ACKs go first, but hold no take back: the board itself keeps the session's next answer until one
            # is settled or past its open limit, and a take reopens a mailbox an ACK found gone (OFFLINE).
            self.settle()
            with self.lock:
                if self.pending is not None and not self.pending['started'] and self.clock() - self.pending['at'] >= NEVER_STARTED:
                    self.pending = None
                session = None if self.closed or self.running or self.pending is not None else self.session
            if session is not None:
                self.take(session)
        finally:
            with self.lock:
                self.taking, self.taker = False, None
                again, self.again = self.again, False
                owed_close, self.close_owed = self.close_owed, False
                self.idle.set()
            if owed_close:
                self.finish_close()
            elif again:
                self.deliver()

    def take(self, session):
        kept, message = self.kept, None
        self.kept = None
        if kept is not None and kept['session'] == session and self.holds_kept(kept):
            message = kept['message']
        elif kept is not None and kept['session'] != session:
            self.give_back(kept['session'], kept['message'])
        if message is None:
            taken = self.call('take', session)
            if not isinstance(taken, dict):
                self.once('MAILBOX_FAILED')
                return
            self.failing.discard('MAILBOX_FAILED')
            if isinstance(taken.get('watch'), str):
                self.watch = taken['watch']
            message = taken.get('message')
            if message is None:
                if taken.get('deferred') is True and self.asks < DEFERRED_ASKS:
                    self.asks += 1
                    self.ask_at = self.clock() + 0.25
                else:
                    self.asks, self.ask_at = 0, None
                return
            self.asks, self.ask_at = 0, None
            if not all(isinstance(message.get(key), str) for key in ('id', 'nonce', 'text', 'ref')):
                self.once('MAILBOX_FAILED')
                return
        with self.lock:
            cli = self.cli()
            # The CLI's own flag too: a turn the person started this instant has not reached the hooks yet.
            ready = not self.closed and self.session == session and not self.running and self.pending is None \
                and cli is not None and not getattr(cli, '_agent_running', False)
            injected = ready and self.ctx.inject_message(message['text'], role='user') is True
            if injected:
                self.pending = {'id': message['id'], 'nonce': message['nonce'], 'session': session, 'started': False, 'at': self.clock()}
        if not injected:
            if ready:
                self.once('INJECT_REFUSED')
            self.give_back(session, message)
            return
        # Given first, then marked: a mark that fails leaves the claim to run out on the board (never handed out
        # again), which beats sending the same answer twice.
        accepted = self.call('accept', session, ['--id', message['id'], '--nonce', message['nonce'], '--awaits-ack'])
        if not (isinstance(accepted, dict) and accepted.get('ok') is True):
            self.once('ACCEPT_FAILED')

    def poll(self):
        """One step of the plugin's own thread: a changed messages.json, an ask again after a deferred take, the tick."""
        now = self.clock()
        due = False
        if self.watch is not None:
            try:
                mark = os.stat(os.path.join(self.watch, 'messages.json')).st_mtime_ns
            except OSError:
                mark = None
            if mark != self.mark:
                self.mark, due = mark, True
        if self.ask_at is not None and now >= self.ask_at:
            self.ask_at, due = None, True
        if now >= self.tick_at:
            self.tick_at, due = now + TICK, True
        if due:
            self.deliver()

    def close(self):
        """At exit: nothing more is injected; a take under way finishes first and gives its claim back, so ending the
        mailbox cannot strand it; a kept claim goes back; an owed ACK is asked once more; the mailbox ends; the record goes last,
        and stays when the board did not save the end."""
        with self.lock:
            if self.closed:
                return
            self.closed = True
            self.close_by = self.clock() + CLOSE_WAIT
            if self.taking and self.taker == threading.get_ident():
                # Called from inside the take itself (a hook it set off): the take's own end finishes the close.
                self.close_owed = True
                return
        self.idle.wait(CLOSE_WAIT)
        self.finish_close()

    def finish_close(self):
        with self.lock:
            kept, session = self.kept, self.session
            self.kept = None
        self.settle()
        if kept is not None:
            self.call('release', kept['session'], ['--ref', kept['message']['ref']], 5)
        if session is not None and self.cli() is not None and not self.end(session):
            # Kept, so the next start's cleanup or the mailbox's expiry ends it.
            self.once('END_FAILED')
            return
        try:
            os.remove(self.record)
        except OSError:
            pass

    def end(self, session):
        """Ends the session's mailbox: True once the board saved it, asked again END_GAP apart, END_TRIES tries at most."""
        close_by = self.close_by if self.close_by is not None else self.clock() + CLOSE_WAIT
        for tries in range(1, END_TRIES + 1):
            answer = self.call('end', session, (), 5)
            if isinstance(answer, dict) and answer.get('ok') is True:
                return True
            if tries == END_TRIES or self.clock() + END_GAP >= close_by:
                return False
            self.sleep(END_GAP)
        return False


def register(ctx, folder=HERE, start=True):
    try:
        with open(os.path.join(folder, 'board.json'), encoding='utf8') as file:
            config = json.load(file)
        call = board_call(config)
    except (OSError, ValueError, KeyError, TypeError):
        call = lambda *_args, **_kwargs: None
    receiver = Receiver(ctx, call, folder)
    for name in ('on_session_start', 'on_session_reset', 'pre_llm_call', 'post_llm_call', 'on_session_end'):
        ctx.register_hook(name, getattr(receiver, name))
    atexit.register(receiver.close)
    if start:
        def loop():
            while not receiver.closed:
                time.sleep(1)
                try:
                    receiver.poll()
                except Exception:
                    receiver.once('POLL_FAILED')
        threading.Thread(target=loop, name='agent-board', daemon=True).start()
    return receiver
