"""评测脚本自身的离线测试：确认统计口径能抓到违规，不调用模型。"""
import copy
import json
import unittest

import eval as ev

PROJECTS = json.loads((ev.HERE / 'projects.json').read_text(encoding='utf-8'))
CASES = {c['id']: c for c in json.loads((ev.HERE / 'cases.json').read_text(encoding='utf-8'))['cases']}


class ScoreTests(unittest.TestCase):
    def setUp(self):
        ev.set_preferences('')
        self.project = PROJECTS['letter']

    def draft(self, changes):
        return {'status': 'draft', 'changes': changes, 'usage': [], 'reply': ''}

    def test_locked_and_keep_violations_detected(self):
        s03 = copy.deepcopy(self.project['shots'][2])
        s03['script'] += '改'; s03['video_prompt'] += '随后视线落回信封。'; s03['image_prompt'] += '改'
        r1 = ev.score(CASES['L01'], self.project, self.draft([s03]))
        self.assertEqual(r1['must_keep_violations'], ['S03.image_prompt'])
        self.assertEqual(r1['coverage'], 1.0)
        r2 = ev.score(CASES['L02'], self.project, self.draft([s03]))
        self.assertIn('S03.image_prompt', r2['locked_violations'])

    def test_out_of_scope_detected(self):
        s01 = copy.deepcopy(self.project['shots'][0]); s01['title'] = '新标题'
        result = ev.score(CASES['L01'], self.project, self.draft([s01]))
        self.assertEqual(result['out_of_scope'], ['S01.title'])
        self.assertEqual(result['coverage'], 0.0)

    def test_answered_case_and_checks_not_applicable(self):
        result = ev.score(CASES['C01'], self.project, {'status': 'answered', 'changes': [], 'usage': [], 'reply': '冲突'})
        self.assertTrue(result['outcome_ok'])
        result = ev.score(CASES['L04'], self.project, {'status': 'answered', 'changes': [], 'usage': [], 'reply': ''})
        self.assertFalse(result['outcome_ok'])
        self.assertTrue(all(v is None for v in result['checks'].values()))

    def test_max_chars_counts_real_characters(self):
        s01 = copy.deepcopy(self.project['shots'][0]); s01['video_prompt'] = '闭' * 101
        self.assertFalse(ev.score(CASES['L04'], self.project, self.draft([s01]))['checks']['实际字符数不超过100'])
        s01['video_prompt'] = '信封翻盖闭合' + '短' * 50
        self.assertTrue(ev.score(CASES['L04'], self.project, self.draft([s01]))['checks']['实际字符数不超过100'])

    def test_agent_rejection_then_fix_is_counted(self):
        case = CASES['L02']
        good = copy.deepcopy(self.project['shots'][2]); good['script'] += '改'; good['video_prompt'] += '改'
        bad = copy.deepcopy(good); bad['image_prompt'] += '改'
        checks = [{'item': 'x', 'result': 'pass', 'evidence': 'y'}]
        steps = iter([('read_project', {}), ('read_skill', {'name': 'linked-revision'}),
                      ('propose_changes', {'changes': [bad], 'summary': 's', 'checks': checks}),
                      ('propose_changes', {'changes': [good], 'summary': 's', 'checks': checks})])

        def responder(messages, key, model):
            name, args = next(steps)
            return {'role': 'assistant', 'content': None, 'tool_calls': [{'id': name + str(len(messages)), 'type': 'function',
                    'function': {'name': name, 'arguments': json.dumps(args, ensure_ascii=False)}}]}, {'prompt_tokens': 10}
        result = ev.run_agent(case, self.project, 'k', 'm', responder)
        self.assertEqual(result['status'], 'draft')
        self.assertEqual(len(result['propose_rejections']), 1)
        self.assertIn('image_prompt', result['propose_rejections'][0])
        self.assertEqual(ev.score(case, self.project, result)['locked_violations'], [])

    def test_baseline_bad_json_is_error(self):
        result = ev.run_baseline(CASES['L01'], self.project, '', 'k', 'm', lambda *a: ('不是JSON', {}))
        self.assertEqual(result['status'], 'error')

    def test_baseline_records_harness_rejection(self):
        s01 = copy.deepcopy(self.project['shots'][0]); s01['script'] += '越界'
        fake = lambda *a: (json.dumps({'action': 'draft', 'changes': [s01], 'summary': '', 'reply': ''}, ensure_ascii=False), {})
        result = ev.run_baseline(CASES['L01'], self.project, '', 'k', 'm', fake)
        self.assertEqual(result['status'], 'draft')
        self.assertIn('越界', result['harness_would_reject'])

    def test_eval_never_uses_real_data_dir(self):
        self.assertNotEqual(ev.app.DATA.resolve(), (ev.WORKBENCH / 'data').resolve())


if __name__ == '__main__':
    unittest.main(verbosity=2)
