"""Tests of the board's Hermes Agent plugin (#233), with a stand-in `ctx` and a stand-in board.

tests/hermes-plugin.test.mjs runs one test of this file per case-table title:
    python -B tests/hermes_plugin_test.py <TestName.test_method>
Nothing here runs Hermes or a model. The one test that talks to the real board script gets its folders from
HERMES_PLUGIN_BOARD (a JSON object the Node test writes); every id and word is synthetic.
"""
import importlib.util
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PLUGIN = os.path.join(ROOT, 'hooks', 'receivers', 'hermes-plugin', '__init__.py')


def load_plugin():
    spec = importlib.util.spec_from_file_location('agent_board_hermes_plugin', PLUGIN)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


class Cli:
    def __init__(self):
        self._agent_running = False


class Manager:
    def __init__(self, cli):
        self._cli_ref = cli


class Ctx:
    """The parts of Hermes's PluginContext the plugin uses."""

    def __init__(self, cli=True, accepts=True):
        self.cli = Cli() if cli else None
        self._manager = Manager(self.cli)
        self.hooks = {}
        self.injected = []
        self.accepts = accepts

    def register_hook(self, name, callback, **_):
        self.hooks[name] = callback

    def inject_message(self, content, role='user', **_):
        if not self.accepts:
            return False
        self.injected.append((content, role))
        return True


class Board:
    """A stand-in for the board script's --mailbox answers, with the board's claim rules: a take claims the oldest
    queued message of the session under a named ref with a 30-second lease; a claim nobody accepted or gave back
    by then reads uncertain with HOLDER_LOST and is never handed out again; while a message is claimed, or handed
    over and waiting for its ACK, the session's next message is not handed out. messages.json is written on each
    change, as the board does."""

    def __init__(self, folder, clock):
        self.folder = folder
        self.clock = clock
        self.messages = []
        self.calls = []
        self.fail = set()
        # action -> code: the call answers {ok: false, code}, as the real script answers a failed call (exit 0).
        self.codes = {}
        self.enrolled = set()
        self.deferred = 0
        self.during = {}
        self.count = 0
        self.save()

    def save(self):
        with open(os.path.join(self.folder, 'messages.json'), 'w', newline='') as file:
            json.dump({'version': 2, 'messages': self.messages}, file)

    def queue(self, session, text):
        self.count += 1
        nonce = 'a%05x' % self.count
        one = {'id': 'm%d' % self.count, 'to': 'hermes:' + session, 'status': 'queued', 'nonce': nonce, 'error': '', 'text': text}
        self.messages.append(one)
        self.save()
        return one

    def expire(self):
        # As the board, it writes the file only when something changed: an idle poll does not rewrite it. An accepted
        # message with no ACK 30 minutes after its take (OPEN_LIMIT_MS) reads expired and holds the session no longer.
        for one in self.messages:
            if one['status'] == 'uncertain' and one.get('ref') and self.clock() - one['claimed'] >= 30:
                one['error'] = 'HOLDER_LOST'
                one.pop('ref')
                self.save()
            if one['status'] == 'accepted' and one['error'] == '' and self.clock() - one['claimed'] >= 1800:
                one['error'] = 'EXPIRED'
                self.save()

    def dismiss(self, one):
        next(m for m in self.messages if m['id'] == one['id'])['error'] = 'DISMISSED'
        self.save()

    def holds(self, session):
        return any(one['to'] == 'hermes:' + session and one['error'] == '' and one['status'] in ('uncertain', 'accepted') for one in self.messages)

    def __call__(self, action, session, extra=(), wait=15):
        extra = list(extra)
        self.calls.append((action, session, extra))
        hook = self.during.pop(action, None)
        if hook is not None:
            hook()
        if action in self.fail:
            return None
        if action in self.codes:
            return {'ok': False, 'code': self.codes[action]}
        self.expire()
        flag = lambda name: extra[extra.index(name) + 1] if name in extra else None
        if action == 'take':
            # A take opens the session's mailbox again (enrollMailbox), as the real one does.
            self.enrolled.add(session)
            if self.deferred > 0:
                self.deferred -= 1
                return {'watch': self.folder, 'message': None, 'deferred': True}
            if self.holds(session):
                return {'watch': self.folder, 'message': None, 'deferred': False}
            for one in self.messages:
                if one['to'] == 'hermes:' + session and one['status'] == 'queued':
                    one.update(status='uncertain', ref='r%011x' % self.count, claimed=self.clock())
                    self.count += 1
                    self.save()
                    text = 'Start your reply with the line ACK %s, then carry on.\n<<<AB-%s\n%s\nAB-%s>>>' % (one['nonce'], one['nonce'], one['text'], one['nonce'])
                    return {'watch': self.folder, 'message': {'id': one['id'], 'nonce': one['nonce'], 'text': text, 'summary': one['text'], 'ref': one['ref']}, 'deferred': False}
            return {'watch': self.folder, 'message': None, 'deferred': False}
        if action == 'release':
            for one in self.messages:
                if one.get('ref') == flag('--ref') and one['status'] == 'uncertain' and one['error'] == '':
                    one.update(status='queued')
                    one.pop('ref')
            self.save()
            return {'ok': True}
        if action == 'accept':
            for one in self.messages:
                if one['id'] == flag('--id') and one['nonce'] == flag('--nonce') and one['status'] == 'uncertain':
                    one.update(status='accepted', awaitsAck='--awaits-ack' in extra)
            self.save()
            return {'ok': True}
        if action == 'ack':
            # The real ack's codes (hooks/board-messaging.ts mailbox-ack, hooks/messaging.ts messageReceipt).
            if session not in self.enrolled:
                return {'ok': False, 'code': 'OFFLINE'}
            one = next((m for m in self.messages if m['id'] == flag('--id') and m['to'] == 'hermes:' + session), None)
            code = 'TARGET_MISMATCH' if one is None else 'MESSAGE_DISMISSED' if one['error'] == 'DISMISSED' \
                else 'CLAIM_REQUIRED' if one['status'] == 'queued' else 'TARGET_MISMATCH' if one['nonce'] != flag('--nonce') \
                else 'MESSAGE_EXPIRED' if one['error'] == 'EXPIRED' else None
            if code is not None:
                return {'ok': False, 'code': code}
            one.update(status='acknowledged')
            self.save()
            return {'ok': True}
        if action == 'end':
            self.enrolled.discard(session)
            return {'ok': True}
        raise AssertionError('unexpected call ' + action)

    def actions(self, name):
        return [call for call in self.calls if call[0] == name]

    def status(self, one):
        return next(m for m in self.messages if m['id'] == one['id'])['status']


class Base(unittest.TestCase):
    def setUp(self):
        self.plugin = load_plugin()
        self.folder = tempfile.mkdtemp(prefix='hermes-plugin-')
        self.addCleanup(shutil.rmtree, self.folder, True)
        self.clock = Clock()
        self.board = Board(self.folder, self.clock)
        self.ctx = Ctx()
        self.logged = []
        self.receiver = self.plugin.Receiver(self.ctx, self.board, self.folder, clock=self.clock, pid=4242, log=self.logged.append)

    def turn(self, session, text='Synthetic prompt', reply='Synthetic reply', end=True):
        """One whole turn as Hermes reports it to a plugin."""
        self.receiver.pre_llm_call(session_id=session, user_message=text)
        if end:
            self.receiver.post_llm_call(session_id=session, user_message=text, assistant_response=reply)

    def injected_turn(self, session, reply=None):
        """The turn the last injection started, answered with its ACK line unless a reply is given."""
        text = self.ctx.injected[-1][0]
        nonce = text.split('ACK ', 1)[1][:6]
        self.turn(session, text, ('ACK %s\nSynthetic answer' % nonce) if reply is None else reply)
        return nonce

    def record(self):
        path = os.path.join(self.folder, 'live', '4242.json')
        if not os.path.exists(path):
            return None
        with open(path) as file:
            return json.load(file)


class Idle(Base):
    def test_real_board_idle(self):
        config = json.loads(os.environ['HERMES_PLUGIN_BOARD'])
        receiver = self.plugin.Receiver(self.ctx, self.plugin.board_call(config), self.folder, clock=self.clock, pid=4242, log=self.logged.append)
        session = config['session']
        receiver.pre_llm_call(session_id=session, user_message='Synthetic prompt')
        receiver.post_llm_call(session_id=session, user_message='Synthetic prompt', assistant_response='Synthetic reply')
        self.assertEqual(len(self.ctx.injected), 1, self.logged)
        text, role = self.ctx.injected[0]
        self.assertEqual(role, 'user')
        nonce = text.split('ACK ', 1)[1][:6]
        self.assertIn('Synthetic board answer', text)
        receiver.deliver()
        receiver.pre_llm_call(session_id=session, user_message=text)
        receiver.post_llm_call(session_id=session, user_message=text, assistant_response='ACK %s\nSynthetic answer' % nonce)
        receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        receiver.close()
        print(json.dumps({'nonce': nonce}))

    def test_idle_injected_once(self):
        one = self.board.queue('s1', 'Synthetic board answer')
        self.turn('s1')
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertIn('ACK %s' % one['nonce'], self.ctx.injected[0][0])
        self.assertEqual(self.ctx.injected[0][1], 'user')
        accepts = self.board.actions('accept')
        self.assertEqual(len(accepts), 1)
        self.assertIn('--awaits-ack', accepts[0][2])
        self.assertEqual(self.board.status(one), 'accepted')
        self.receiver.deliver()
        self.receiver.poll()
        self.assertEqual(len(self.ctx.injected), 1)


class Waits(Base):
    def test_turn_waits(self):
        self.turn('s1')
        self.receiver.pre_llm_call(session_id='s1', user_message='Synthetic prompt')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.receiver.poll()
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(self.board.status(one), 'queued')
        self.receiver.post_llm_call(session_id='s1', user_message='Synthetic prompt', assistant_response='Synthetic reply')
        self.assertEqual(len(self.ctx.injected), 1)
        # A turn that ends interrupted (on_session_end, no post_llm_call) also lets a waiting answer go.
        self.injected_turn('s1')
        self.receiver.pre_llm_call(session_id='s1', user_message='Synthetic prompt')
        self.board.queue('s1', 'Second synthetic answer')
        self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.receiver.on_session_end(session_id='s1', interrupted=True)
        self.assertEqual(len(self.ctx.injected), 2)


class TakeInFlight(Base):
    def test_turn_starts_during_take(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.board.during['take'] = lambda: self.receiver.pre_llm_call(session_id='s1', user_message='Typed prompt')
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(len(self.board.actions('release')), 1)
        self.assertEqual(self.board.status(one), 'queued')
        self.receiver.post_llm_call(session_id='s1', user_message='Typed prompt', assistant_response='Synthetic reply')
        self.assertEqual(len(self.ctx.injected), 1)

    def test_cli_running_flag(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        # The person pressed Enter: the CLI runs a turn its hooks have not reported yet.
        self.board.during['take'] = lambda: setattr(self.ctx.cli, '_agent_running', True)
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(self.board.status(one), 'queued')
        self.ctx.cli._agent_running = False
        self.turn('s1', 'Typed prompt')
        self.assertEqual(len(self.ctx.injected), 1)


class RaisingCli:
    """A CLI whose running flag cannot be read: the read raises."""

    def __init__(self, error):
        self.error = error

    @property
    def _agent_running(self):
        raise self.error('synthetic unreadable flag')


class BusyFlag(Base):
    """The CLI's own running flag: only the value False itself says no turn runs."""

    def idle_session(self):
        """Session s1 after one finished turn, with the calls of that turn forgotten."""
        self.turn('s1')
        self.board.calls.clear()

    def with_cli(self, cli):
        self.ctx.cli = self.ctx._manager._cli_ref = cli

    def assert_given_back(self, one):
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(self.board.actions('accept'), [])
        self.assertEqual(len(self.board.actions('release')), 1)
        self.assertEqual(self.board.status(one), 'queued')

    def assert_injected_once(self, one):
        for _ in range(3):
            self.receiver.deliver()
            self.receiver.poll()
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertIn('ACK %s' % one['nonce'], self.ctx.injected[0][0])
        self.assertEqual(len(self.board.actions('accept')), 1)
        self.assertEqual(self.board.status(one), 'accepted')

    def test_missing(self):
        self.idle_session()
        del self.ctx.cli._agent_running
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.assert_given_back(one)

    def test_read_raises(self):
        for error in (RuntimeError, AttributeError):
            with self.subTest(error=error.__name__):
                self.setUp()
                self.idle_session()
                self.with_cli(RaisingCli(error))
                one = self.board.queue('s1', 'Synthetic board answer')
                self.receiver.deliver()
                self.assert_given_back(one)

    def test_not_exactly_false(self):
        for flag in (None, 0, '', 1, 'running', object()):
            with self.subTest(flag=repr(flag)):
                self.setUp()
                self.idle_session()
                self.ctx.cli._agent_running = flag
                one = self.board.queue('s1', 'Synthetic board answer')
                self.receiver.deliver()
                self.assert_given_back(one)

    def test_missing_during_take(self):
        self.idle_session()
        one = self.board.queue('s1', 'Synthetic board answer')
        self.board.during['take'] = lambda: delattr(self.ctx.cli, '_agent_running')
        self.receiver.deliver()
        self.assert_given_back(one)

    def test_flag_reads_false_later(self):
        self.idle_session()
        del self.ctx.cli._agent_running
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.assert_given_back(one)
        self.ctx.cli._agent_running = False
        self.assert_injected_once(one)

    def test_kept_claim_injected_once(self):
        self.idle_session()
        del self.ctx.cli._agent_running
        self.board.fail.add('release')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])
        self.board.fail.discard('release')
        self.clock.now += 10
        self.ctx.cli._agent_running = False
        self.assert_injected_once(one)
        self.assertEqual(len(self.board.actions('take')), 1)

    def test_kept_claim_goes_back(self):
        self.idle_session()
        del self.ctx.cli._agent_running
        self.board.fail.add('release')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])
        self.board.fail.discard('release')
        self.clock.now += 10
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(len(self.board.actions('take')), 1)
        self.assertEqual(len(self.board.actions('release')), 2)
        self.assertEqual(self.board.status(one), 'queued')
        self.ctx.cli._agent_running = False
        self.assert_injected_once(one)

    def test_logged_once(self):
        lines = lambda: [line for line in self.logged if 'BUSY_FLAG_UNREADABLE' in line]
        # A turn the flag reports (True) and an idle CLI (False) are both readable: nothing is said about the flag.
        self.idle_session()
        self.board.queue('s1', 'Synthetic board answer')
        self.board.during['take'] = lambda: setattr(self.ctx.cli, '_agent_running', True)
        self.receiver.deliver()
        self.ctx.cli._agent_running = False
        self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertEqual(lines(), [])
        unreadable = {
            'missing': lambda: delattr(self.ctx.cli, '_agent_running'),
            'raising': lambda: self.with_cli(RaisingCli(RuntimeError)),
            'not a bool': lambda: setattr(self.ctx.cli, '_agent_running', None),
        }
        for name, break_flag in unreadable.items():
            with self.subTest(flag=name):
                self.setUp()
                self.idle_session()
                break_flag()
                one = self.board.queue('s1', 'Synthetic board answer')
                for _ in range(3):
                    self.receiver.deliver()
                    self.clock.now += 61
                    self.receiver.poll()
                self.assertEqual(self.ctx.injected, [])
                self.assertEqual(self.board.actions('accept'), [])
                self.assertEqual(self.board.status(one), 'queued')
                self.assertEqual(len(lines()), 1, self.logged)


class Kept(Base):
    def test_kept_inside_lease(self):
        self.turn('s1')
        self.board.calls.clear()
        one = self.board.queue('s1', 'Synthetic board answer')
        self.board.during['take'] = lambda: self.receiver.pre_llm_call(session_id='s1', user_message='Typed prompt')
        self.board.fail.add('release')
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])
        self.board.fail.discard('release')
        self.clock.now += 10
        self.receiver.post_llm_call(session_id='s1', user_message='Typed prompt', assistant_response='Synthetic reply')
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertIn('ACK %s' % one['nonce'], self.ctx.injected[0][0])
        self.assertEqual(len(self.board.actions('take')), 1)
        self.assertEqual(self.board.status(one), 'accepted')

    def test_kept_past_lease(self):
        self.turn('s1')
        self.board.calls.clear()
        one = self.board.queue('s1', 'Synthetic board answer')
        self.board.during['take'] = lambda: self.receiver.pre_llm_call(session_id='s1', user_message='Typed prompt')
        self.board.fail.add('release')
        self.receiver.deliver()
        self.board.fail.discard('release')
        self.clock.now += 31
        self.board.expire()
        self.receiver.post_llm_call(session_id='s1', user_message='Typed prompt', assistant_response='Synthetic reply')
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(self.board.status(one), 'uncertain')
        self.assertEqual(len(self.board.actions('take')), 2)
        two = self.board.queue('s1', 'Second synthetic answer')
        self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertIn('ACK %s' % two['nonce'], self.ctx.injected[0][0])


class Once(Base):
    def test_no_double(self):
        self.turn('s1')
        self.board.calls.clear()
        self.board.queue('s1', 'Synthetic board answer')
        # A tick lands while the take runs: no second take beside it.
        self.board.during['take'] = self.receiver.deliver
        self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertEqual(len(self.board.actions('take')), 1)
        # Ticks while the injected turn has not started yet take nothing.
        for _ in range(3):
            self.receiver.deliver()
            self.receiver.poll()
        self.assertEqual(len(self.board.actions('take')), 1)
        self.assertEqual(len(self.ctx.injected), 1)

    def test_failed_accept(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.board.fail.add('accept')
        self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertEqual(self.board.actions('release'), [])
        self.board.fail.discard('accept')
        self.injected_turn('s1', 'Synthetic answer without the line')
        self.clock.now += 31
        for _ in range(3):
            self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertEqual(self.board.status(one), 'uncertain')
        self.assertEqual(self.board.actions('release'), [])


class Second(Base):
    def test_second_answer(self):
        self.turn('s1')
        first = self.board.queue('s1', 'First synthetic answer')
        self.receiver.deliver()
        self.receiver.pre_llm_call(session_id='s1', user_message=self.ctx.injected[0][0])
        second = self.board.queue('s1', 'Second synthetic answer')
        self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        nonce = first['nonce']
        self.receiver.post_llm_call(session_id='s1', user_message=self.ctx.injected[0][0], assistant_response='ACK %s' % nonce)
        self.assertEqual(self.board.status(first), 'acknowledged')
        self.assertEqual(len(self.ctx.injected), 2)
        self.assertIn('ACK %s' % second['nonce'], self.ctx.injected[1][0])

    def test_second_after_no_ack(self):
        self.turn('s1')
        first = self.board.queue('s1', 'First synthetic answer')
        self.receiver.deliver()
        self.injected_turn('s1', 'Synthetic answer without the line')
        self.board.queue('s1', 'Second synthetic answer')
        for _ in range(3):
            self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertEqual(self.board.status(first), 'accepted')
        self.assertGreaterEqual(len(self.board.actions('take')), 2)


class Ack(Base):
    def test_ack(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        text = self.ctx.injected[0][0]
        # A typed turn that runs first settles nothing, even with the nonce in its reply, and keeps the pending ACK.
        self.turn('s1', 'Typed prompt', 'ACK %s' % one['nonce'])
        self.assertEqual(self.board.actions('ack'), [])
        # The injected turn with another nonce, then none, settles nothing.
        self.receiver.pre_llm_call(session_id='s1', user_message=text)
        self.receiver.post_llm_call(session_id='s1', user_message=text, assistant_response='ACK ffffff\nSynthetic answer')
        self.assertEqual(self.board.actions('ack'), [])
        self.assertEqual(self.board.status(one), 'accepted')

    def test_ack_settles(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.turn('s1', 'Typed prompt', 'Synthetic reply')
        self.injected_turn('s1')
        acks = self.board.actions('ack')
        self.assertEqual(len(acks), 1)
        self.assertIn(one['id'], acks[0][2])
        self.assertIn(one['nonce'], acks[0][2])
        self.assertEqual(self.board.status(one), 'acknowledged')
        self.assertEqual(len(self.ctx.injected), 1)

    def test_ack_counts_utf16_units(self):
        # The board's limit is 200 UTF-16 units (hooks/messaging.ts ACK_MAX, a JavaScript length): 100 emoji are 100
        # Python characters but 200 units, so the line goes over and only the bare ACK is sent, as the board's ackLine does.
        emoji = '\U0001F600' * 100
        self.assertEqual(self.plugin.ack_line('ACK a00001 ' + emoji, 'a00001'), 'ACK a00001')
        self.assertEqual(self.plugin.ack_line('ACK a00001 ' + '\U0001F600' * 94, 'a00001'), 'ACK a00001 ' + '\U0001F600' * 94)
        self.assertEqual(self.plugin.ack_line('ACK a00001 ' + '\U0001F600' * 95, 'a00001'), 'ACK a00001')
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        nonce = self.ctx.injected[-1][0].split('ACK ', 1)[1][:6]
        self.injected_turn('s1', 'ACK %s %s\nSynthetic answer' % (nonce, emoji))
        acks = self.board.actions('ack')
        self.assertEqual(len(acks), 1)
        self.assertEqual(acks[0][2], ['--id', one['id'], '--nonce', nonce])  # the bare ACK: no summary
        self.assertEqual(self.board.status(one), 'acknowledged')


class AckOwed(Base):
    def test_failed_ack_is_asked_again(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.board.fail.add('ack')
        self.injected_turn('s1')
        self.assertEqual(self.board.status(one), 'accepted')
        two = self.board.queue('s1', 'Second synthetic answer')
        self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.board.fail.discard('ack')
        self.clock.now += 61
        self.receiver.poll()
        self.assertEqual(self.board.status(one), 'acknowledged')
        self.assertEqual(len(self.board.actions('ack')), 3)
        # Once the ACK is saved the board hands the next answer out, and the first is never injected again.
        self.assertEqual(len(self.ctx.injected), 2)
        self.assertIn('ACK %s' % two['nonce'], self.ctx.injected[1][0])

    def test_owed_ack_at_exit(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.board.fail.add('ack')
        self.injected_turn('s1')
        self.board.fail.discard('ack')
        self.receiver.close()
        self.assertEqual(self.board.status(one), 'acknowledged')


def logged(test, code):
    return len([line for line in test.logged if code in line])


class AckRetry(Base):
    """An ACK the board could not save yet: the script answers {ok: false} with a code that is not the board's decision."""

    def test_board_not_running_then_ok(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.board.codes['ack'] = 'BOARD_NOT_RUNNING'
        self.injected_turn('s1')
        two = self.board.queue('s1', 'Second synthetic answer')
        self.clock.now += 61
        self.receiver.poll()
        self.assertEqual(self.board.status(one), 'accepted')
        del self.board.codes['ack']
        self.clock.now += 61
        self.receiver.poll()
        self.assertEqual(self.board.status(one), 'acknowledged')
        self.assertEqual(len(self.ctx.injected), 2)
        self.assertIn('ACK %s' % two['nonce'], self.ctx.injected[1][0])

    def test_offline_take_re_enrols(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.board.enrolled.discard('s1')
        self.injected_turn('s1')
        # The ACK answered OFFLINE (no mailbox): the take still runs and opens it again, so the next settle saves.
        self.assertEqual(self.board.status(one), 'accepted')
        self.assertIn('s1', self.board.enrolled)
        self.clock.now += 61
        self.receiver.poll()
        self.assertEqual(self.board.status(one), 'acknowledged')
        self.assertEqual(len(self.ctx.injected), 1)


class AckEnds(Base):
    """An ACK the board decided on (the message gone, another session or nonce) ends after one call."""

    def ended(self, code, change):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        change(one)
        self.injected_turn('s1')
        for _ in range(3):
            self.clock.now += 61
            self.receiver.poll()
        self.assertEqual(len(self.board.actions('ack')), 1, code)
        self.assertEqual(logged(self, 'ACK_REFUSED'), 1, code)

    def test_dismissed(self):
        self.ended('MESSAGE_DISMISSED', self.board.dismiss)

    def test_expired(self):
        self.ended('MESSAGE_EXPIRED', lambda one: self.board.codes.__setitem__('ack', 'MESSAGE_EXPIRED'))

    def test_target_mismatch(self):
        self.ended('TARGET_MISMATCH', lambda one: self.board.codes.__setitem__('ack', 'TARGET_MISMATCH'))

    def test_busy_store_is_not_an_end(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.board.codes['ack'] = 'MESSAGE_STORE_BUSY'
        self.injected_turn('s1')
        self.clock.now += 61
        self.receiver.poll()
        del self.board.codes['ack']
        self.clock.now += 61
        self.receiver.poll()
        self.assertEqual(self.board.status(one), 'acknowledged')
        self.assertEqual(logged(self, 'ACK_REFUSED'), 0)


class AckDropped(Base):
    def test_dropped_after_the_open_limit(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.board.codes['ack'] = 'BOARD_NOT_RUNNING'
        self.injected_turn('s1')
        two = self.board.queue('s1', 'Second synthetic answer')
        while self.clock.now < 1000 + 1800 - 61:
            self.clock.now += 61
            self.receiver.poll()
        asked = len(self.board.actions('ack'))
        self.assertGreater(asked, 20)
        self.assertEqual(len(self.ctx.injected), 1)
        # At exactly 30 minutes from the take the ACK is not asked again.
        self.clock.now = 1000 + 1800
        self.receiver.settle()
        self.assertEqual(len(self.board.actions('ack')), asked)
        self.assertEqual(logged(self, 'ACK_DROPPED'), 1)
        for _ in range(5):
            self.clock.now += 61
            self.receiver.poll()
        # Dropped at 30 minutes from its take: no more calls, logged once; the board freed the next answer, and the
        # first is never injected again.
        self.assertEqual(len(self.board.actions('ack')), asked)
        self.assertEqual(logged(self, 'ACK_DROPPED'), 1)
        self.assertEqual(len(self.ctx.injected), 2)
        self.assertIn('ACK %s' % two['nonce'], self.ctx.injected[1][0])
        self.assertNotIn('ACK %s' % one['nonce'], self.ctx.injected[1][0])


class AckOwedElsewhere(Base):
    def test_new_session_answer_goes_in(self):
        self.turn('a')
        one = self.board.queue('a', 'Answer for a')
        self.receiver.deliver()
        # The ACK got no answer at all (the call timed out), so it stays owed.
        self.board.fail.add('ack')
        self.injected_turn('a')
        self.board.queue('b', 'Answer for b')
        self.receiver.on_session_reset(session_id='b')
        self.assertEqual(len(self.ctx.injected), 2)
        self.assertIn('Answer for b', self.ctx.injected[1][0])
        self.assertEqual(self.board.status(one), 'accepted')

    def test_two_owed_both_saved(self):
        self.turn('a')
        one = self.board.queue('a', 'Answer for a')
        self.receiver.deliver()
        self.board.codes['ack'] = 'BOARD_NOT_RUNNING'
        self.injected_turn('a')
        two = self.board.queue('b', 'Answer for b')
        self.receiver.on_session_reset(session_id='b')
        self.injected_turn('b')
        del self.board.codes['ack']
        self.clock.now += 61
        self.receiver.poll()
        self.assertEqual(self.board.status(one), 'acknowledged')
        self.assertEqual(self.board.status(two), 'acknowledged')


class SlowIdle:
    """Stands in for the plugin's idle event: the take under way ends `takes` seconds after the close starts waiting."""

    def __init__(self, takes, finish):
        self.takes, self.finish, self.waits = takes, finish, []

    def wait(self, timeout=None):
        self.waits.append(timeout)
        if timeout is not None and timeout < self.takes:
            return False
        self.finish()
        return True

    def set(self):
        pass

    def clear(self):
        pass


class ExitSlowTake(Base):
    def test_take_of_25_seconds(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        order = []
        started, go = threading.Event(), threading.Event()
        def slow_take():
            started.set()
            go.wait(10)
        self.board.during['take'] = slow_take
        self.board.during['release'] = lambda: order.append('release')
        self.board.during['end'] = lambda: order.append('end')
        worker = threading.Thread(target=self.receiver.deliver)
        worker.start()
        self.assertTrue(started.wait(10))
        self.receiver.idle = SlowIdle(25, lambda: (go.set(), worker.join(10)))
        self.receiver.close()
        go.set()
        worker.join(10)
        self.assertEqual(order, ['release', 'end'])
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(self.board.status(one), 'queued')


class RealCodes(Base):
    """Run by tests/hermes-plugin.test.mjs with HERMES_PLUGIN_CODES, the codes the real board script answered an ack with."""

    def test_real_codes(self):
        real = json.loads(os.environ['HERMES_PLUGIN_CODES'])
        self.assertEqual(real, {'dismissed': 'MESSAGE_DISMISSED', 'offline': 'OFFLINE', 'starting': 'BOARD_NOT_RUNNING', 'damaged': 'INVALID_MESSAGE_STORE'})
        # The stand-in answers the same codes in the same states.
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        flags = ['--id', one['id'], '--nonce', one['nonce']]
        self.board.dismiss(one)
        self.assertEqual(self.board('ack', 's1', flags), {'ok': False, 'code': real['dismissed']})
        self.assertEqual(self.board('ack', 'nobody', flags), {'ok': False, 'code': real['offline']})
        # And the plugin ends only the first: the others stay owed and are asked again at each settle.
        for state, code in real.items():
            calls = []
            receiver = self.plugin.Receiver(Ctx(), lambda *args, **_kwargs: calls.append(args) or {'ok': False, 'code': code},
                                            self.folder, clock=self.clock, pid=4243, log=self.logged.append)
            receiver.owed = [({'id': 'm1', 'nonce': 'a00001', 'session': 's1', 'at': self.clock()}, 'ACK a00001')]
            receiver.settle()
            receiver.settle()
            self.assertEqual(len(receiver.owed), 0 if state == 'dismissed' else 1, code)
            self.assertEqual(len(calls), 1 if state == 'dismissed' else 2, code)


class AckStoreCodes(Base):
    """INVALID_MESSAGE_STORE (and older boards' INVALID_ID or INVALID_TEXT) can come from another, damaged record in the store, so they are asked again."""

    def test_invalid_codes_stay_owed(self):
        for code in ('INVALID_MESSAGE_STORE', 'INVALID_ID', 'INVALID_TEXT'):
            self.setUp()
            self.turn('s1')
            one = self.board.queue('s1', 'Synthetic board answer')
            self.receiver.deliver()
            self.board.codes['ack'] = code
            self.injected_turn('s1')
            self.clock.now += 61
            self.receiver.poll()
            del self.board.codes['ack']
            self.clock.now += 61
            self.receiver.poll()
            self.assertEqual(self.board.status(one), 'acknowledged', code)
            self.assertEqual(logged(self, 'ACK_REFUSED'), 0, code)
            self.assertEqual(len(self.ctx.injected), 1, code)


def real_receiver(test, config, answers):
    """A receiver on the real board script, keeping each answer it got."""
    call = test.plugin.board_call(config)
    def keep(*args, **kwargs):
        answer = call(*args, **kwargs)
        answers.append((args[0], answer))
        return answer
    return test.plugin.Receiver(test.ctx, keep, test.folder, clock=test.clock, pid=4242, log=test.logged.append)


def answered(answers, action):
    return [answer for name, answer in answers if name == action]


class StoreDamaged(Base):
    """Run by tests/hermes-plugin.test.mjs with HERMES_PLUGIN_BOARD: the real board script and its message store."""

    def test_real_damaged_store(self):
        config = json.loads(os.environ['HERMES_PLUGIN_BOARD'])
        store = os.path.join(config['directory'], 'messages.json')
        answers = []
        receiver = real_receiver(self, config, answers)
        session = config['session']
        receiver.pre_llm_call(session_id=session, user_message='Synthetic prompt')
        receiver.post_llm_call(session_id=session, user_message='Synthetic prompt', assistant_response='Synthetic reply')
        self.assertEqual(len(self.ctx.injected), 1, self.logged)
        text = self.ctx.injected[0][0]
        nonce = text.split('ACK ', 1)[1][:6]
        # Another record in the store gets a damaged id, so a store read answers INVALID_MESSAGE_STORE.
        with open(store, encoding='utf8') as file:
            good = file.read()
        whole = json.loads(good)
        whole['messages'].append(dict(next(one for one in whole['messages'] if one['id'] == config['message']), id='damaged id!'))
        with open(store, 'w', encoding='utf8', newline='') as file:
            json.dump(whole, file)
        receiver.pre_llm_call(session_id=session, user_message=text)
        receiver.post_llm_call(session_id=session, user_message=text, assistant_response='ACK %s\nSynthetic answer' % nonce)
        self.assertEqual(answered(answers, 'ack'), [{'ok': False, 'code': 'INVALID_MESSAGE_STORE'}])
        self.assertEqual(len(receiver.owed), 1)
        # The record is repaired: the next poll saves the original ACK, and nothing is injected twice.
        with open(store, 'w', encoding='utf8', newline='') as file:
            file.write(good)
        self.clock.now += 61
        receiver.poll()
        self.assertEqual(answered(answers, 'ack')[-1], {'ok': True})
        self.assertEqual(receiver.owed, [])
        self.assertEqual(len(self.ctx.injected), 1)
        receiver.close()
        print(json.dumps({'nonce': nonce}))


class EndFails(Base):
    """An end the board did not save keeps the live record: asked at most three times, 1 s apart, inside CLOSE_WAIT."""

    def sleeps(self, receiver, then=None):
        slept = []
        def sleep(seconds):
            slept.append(seconds)
            self.clock.now += seconds
            if then is not None:
                then(len(slept))
        receiver.sleep = sleep
        return slept

    def test_three_tries_then_kept(self):
        self.turn('s1')
        self.board.codes['end'] = 'BOARD_NOT_RUNNING'
        slept = self.sleeps(self.receiver)
        self.receiver.close()
        self.assertEqual(len(self.board.actions('end')), 3)
        self.assertEqual(slept, [1, 1])
        self.assertIsNotNone(self.record())
        self.assertEqual(logged(self, 'END_FAILED'), 1)

    def test_no_answer_then_ok(self):
        self.turn('s1')
        self.board.fail.add('end')
        self.sleeps(self.receiver, lambda tries: self.board.fail.discard('end'))
        self.receiver.close()
        self.assertEqual(len(self.board.actions('end')), 2)
        self.assertIsNone(self.record())
        self.assertEqual(logged(self, 'END_FAILED'), 0)

    def test_inside_the_close_wait(self):
        # The take under way used 29.5 of the 30 seconds: one try, and no wait past the close's own limit.
        self.turn('s1')
        self.board.codes['end'] = 'BOARD_NOT_RUNNING'
        slept = self.sleeps(self.receiver)
        self.receiver.idle = SlowIdle(0, lambda: setattr(self.clock, 'now', self.clock.now + 29.5))
        self.receiver.close()
        self.assertEqual(len(self.board.actions('end')), 1)
        self.assertEqual(slept, [])
        self.assertIsNotNone(self.record())
        self.assertEqual(logged(self, 'END_FAILED'), 1)

    def test_real_end_fails_then_ok(self):
        config = json.loads(os.environ['HERMES_PLUGIN_BOARD'])
        answers = []
        receiver = real_receiver(self, config, answers)
        session = config['session']
        receiver.pre_llm_call(session_id=session, user_message='Synthetic prompt')
        receiver.post_llm_call(session_id=session, user_message='Synthetic prompt', assistant_response='Synthetic reply')
        # A hub still starting (its lock names a live process, its owner record is empty): the end is not saved.
        lock, owner = os.path.join(config['directory'], 'server.lock'), os.path.join(config['directory'], 'server.owner')
        with open(lock, 'w') as file:
            file.write(str(os.getpid()))
        with open(owner, 'w') as file:
            file.write('')
        record = receiver.record
        self.assertTrue(os.path.exists(record))
        receiver.sleep = lambda seconds: None
        receiver.close()
        ends = answered(answers, 'end')
        self.assertEqual(len(ends), 3, ends)
        self.assertTrue(all(isinstance(one, dict) and one.get('ok') is False for one in ends), ends)
        self.assertTrue(os.path.exists(record))
        self.assertEqual(logged(self, 'END_FAILED'), 1)
        # The hub is gone: a later end is saved, and the live record goes.
        os.remove(lock)
        os.remove(owner)
        again = real_receiver(self, config, answers)
        again.switch(session)
        again.sleep = lambda seconds: None
        again.close()
        self.assertEqual(answered(answers, 'end')[-1], {'ok': True})
        self.assertFalse(os.path.exists(record))
        print(json.dumps({'ends': ends}))


class Interrupted(Base):
    def test_interrupted(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        text = self.ctx.injected[0][0]
        self.receiver.pre_llm_call(session_id='s1', user_message=text)
        self.receiver.on_session_end(session_id='s1', interrupted=True)
        self.assertEqual(self.board.actions('ack'), [])
        self.assertEqual(self.board.status(one), 'accepted')
        # The plugin no longer waits on it: a later turn's reply with the nonce settles nothing, and takes run again.
        takes = len(self.board.actions('take'))
        self.turn('s1', 'Typed prompt', 'ACK %s' % one['nonce'])
        self.assertEqual(self.board.actions('ack'), [])
        self.assertGreater(len(self.board.actions('take')), takes)
        self.assertEqual(len(self.ctx.injected), 1)


class Refused(Base):
    def test_inject_false(self):
        self.ctx.accepts = False
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.receiver.deliver()
        self.assertEqual(self.board.actions('accept'), [])
        self.assertEqual(len(self.board.actions('release')), 2)
        self.assertEqual(self.board.status(one), 'queued')
        self.assertEqual(len([line for line in self.logged if 'INJECT_REFUSED' in line]), 1)

    def test_no_cli(self):
        self.ctx = Ctx(cli=False)
        receiver = self.plugin.Receiver(self.ctx, self.board, self.folder, clock=self.clock, pid=4242, log=self.logged.append)
        receiver.pre_llm_call(session_id='s1', user_message='Synthetic prompt')
        receiver.post_llm_call(session_id='s1', user_message='Synthetic prompt', assistant_response='Synthetic reply')
        self.board.queue('s1', 'Synthetic board answer')
        receiver.deliver()
        self.assertEqual(self.board.calls, [])
        self.assertEqual(self.record()['session'], 's1')


class BoardDown(Base):
    def test_board_down(self):
        self.board.fail.add('take')
        self.turn('s1')
        self.receiver.deliver()
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(len([line for line in self.logged if 'MAILBOX_FAILED' in line]), 1)
        self.board.fail.discard('take')
        self.board.queue('s1', 'Synthetic board answer')
        self.clock.now += 61
        self.receiver.poll()
        self.assertEqual(len(self.ctx.injected), 1)

    def test_deferred(self):
        self.board.deferred = 3
        self.board.queue('s1', 'Synthetic board answer')
        self.turn('s1')
        self.assertEqual(self.ctx.injected, [])
        for _ in range(5):
            self.clock.now += 1
            self.receiver.poll()
        self.assertEqual(len(self.ctx.injected), 1)
        # The asks are bounded: a board that keeps deferring is left to the minute tick.
        self.injected_turn('s1')
        self.board.deferred = 1000
        self.board.queue('s1', 'Second synthetic answer')
        self.receiver.deliver()
        before = len(self.board.actions('take'))
        for _ in range(40):
            self.clock.now += 1
            self.receiver.poll()
        self.assertLessEqual(len(self.board.actions('take')) - before, 21)


class Record(Base):
    def test_live_record(self):
        record = self.record()
        self.assertEqual(record['pid'], 4242)
        self.assertIsNone(record['session'])
        self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.receiver.poll()
        self.assertEqual(self.board.calls, [])
        self.receiver.on_session_start(session_id='s1')
        self.assertEqual(self.record()['session'], 's1')
        self.turn('s1')
        self.receiver.on_session_end(session_id='s1', completed=True)
        self.assertEqual(self.record(), {'pid': 4242, 'session': 's1', 'started': self.record()['started']})
        self.assertEqual(self.board.actions('end'), [])
        self.receiver.on_session_reset(session_id='s2')
        self.assertEqual(self.record()['session'], 's2')
        self.assertEqual(self.record()['pid'], 4242)
        self.receiver.close()
        self.assertIsNone(self.record())
        self.assertEqual([call[1] for call in self.board.actions('end')], ['s2'])

    def test_crashed_record(self):
        live = os.path.join(self.folder, 'live')
        stale = os.path.join(live, '999999.json')
        with open(stale, 'w') as file:
            json.dump({'pid': 999999, 'session': 'old', 'started': 1}, file)
        receiver = self.plugin.Receiver(Ctx(), self.board, self.folder, clock=self.clock, pid=4343, log=self.logged.append)
        receiver.on_session_start(session_id='s9')
        with open(os.path.join(live, '4343.json')) as file:
            self.assertEqual(json.load(file)['session'], 's9')
        self.assertTrue(os.path.exists(stale))
        receiver.close()
        self.assertFalse(os.path.exists(os.path.join(live, '4343.json')))


class SessionChange(Base):
    def test_claim_goes_back(self):
        self.turn('a')
        one = self.board.queue('a', 'Answer for a')
        self.board.queue('b', 'Answer for b')
        self.board.during['take'] = lambda: self.receiver.on_session_reset(session_id='b')
        self.receiver.deliver()
        self.assertEqual(self.board.status(one), 'queued')
        for content, _ in self.ctx.injected:
            self.assertNotIn('Answer for a', content)
        self.receiver.deliver()
        self.assertEqual(len(self.ctx.injected), 1)
        self.assertIn('Answer for b', self.ctx.injected[0][0])

    def test_pending_ack_dropped(self):
        self.turn('a')
        one = self.board.queue('a', 'Answer for a')
        self.receiver.deliver()
        self.receiver.on_session_reset(session_id='b')
        text = self.ctx.injected[0][0]
        self.receiver.pre_llm_call(session_id='b', user_message=text)
        self.receiver.post_llm_call(session_id='b', user_message=text, assistant_response='ACK %s' % one['nonce'])
        self.assertEqual(self.board.actions('ack'), [])
        self.assertEqual(self.board.status(one), 'accepted')
        self.assertEqual(len(self.ctx.injected), 1)


class Exit(Base):
    def test_exit_with_kept_claim(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.board.during['take'] = lambda: self.receiver.pre_llm_call(session_id='s1', user_message='Typed prompt')
        self.board.fail.add('release')
        self.receiver.deliver()
        self.board.fail.discard('release')
        order = []
        self.board.during['end'] = lambda: order.append(('end', self.record() is not None))
        self.receiver.close()
        self.assertEqual(self.board.status(one), 'queued')
        self.assertEqual(order, [('end', True)])
        self.assertIsNone(self.record())
        self.receiver.post_llm_call(session_id='s1', user_message='Typed prompt', assistant_response='Synthetic reply')
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])

    def test_exit_with_pending_ack(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        self.receiver.deliver()
        self.receiver.close()
        self.assertEqual(self.board.status(one), 'accepted')
        self.assertEqual(len(self.board.actions('end')), 1)
        self.assertIsNone(self.record())
        self.assertEqual(len(self.ctx.injected), 1)


class ExitDuringTake(Base):
    def test_close_inside_the_take(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        order = []
        self.board.during['take'] = self.receiver.close
        self.board.during['release'] = lambda: order.append('release')
        self.board.during['end'] = lambda: order.append(('end', self.record() is not None))
        self.receiver.deliver()
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(order, ['release', ('end', True)])
        self.assertEqual(self.board.status(one), 'queued')
        self.assertIsNone(self.record())

    def test_close_from_another_thread(self):
        self.turn('s1')
        one = self.board.queue('s1', 'Synthetic board answer')
        order = []
        started, go = threading.Event(), threading.Event()
        def slow_take():
            started.set()
            go.wait(10)
        self.board.during['take'] = slow_take
        self.board.during['release'] = lambda: order.append('release')
        self.board.during['end'] = lambda: order.append('end')
        worker = threading.Thread(target=self.receiver.deliver)
        worker.start()
        self.assertTrue(started.wait(10))
        closer = threading.Thread(target=self.receiver.close)
        closer.start()
        closer.join(0.3)
        # The close waits for the take under way: the mailbox is not ended while its answer is still on its way.
        self.assertTrue(closer.is_alive())
        self.assertEqual(order, [])
        go.set()
        worker.join(10)
        closer.join(10)
        self.assertEqual(order, ['release', 'end'])
        self.assertEqual(self.ctx.injected, [])
        self.assertEqual(self.board.status(one), 'queued')
        self.assertIsNone(self.record())


class Register(Base):
    def test_register(self):
        ctx = Ctx()
        receiver = self.plugin.register(ctx, folder=self.folder, start=False)
        for name in ('pre_llm_call', 'post_llm_call', 'on_session_start', 'on_session_end', 'on_session_reset'):
            self.assertIn(name, ctx.hooks)
        receiver.close()


if __name__ == '__main__':
    unittest.main(argv=[sys.argv[0], *sys.argv[1:]], verbosity=1)
