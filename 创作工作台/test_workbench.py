"""Offline regression tests. Model replies are explicit fixtures, NOT live DeepSeek results."""
import copy
import json
import tempfile
import unittest
from pathlib import Path
import server as app


class WorkbenchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.previous_data = app.DATA
        app.DATA = Path(self.temp.name)
        self.project = json.loads((app.ROOT / 'sample.json').read_text())
        self.change = copy.deepcopy(self.project['shots'][2])
        self.change['script'] = '她先低头捧信停顿，再缓慢抬头望向窗边。双手和信封保持原位，封口完整，没有拆开。'
        self.change['video_prompt'] += ' 抬头前先短暂停顿，再缓慢抬头望向窗边。'

    def tearDown(self):
        app.DATA = self.previous_data
        self.temp.cleanup()

    def run_fixture(self, extra=None, responder=None):
        run = {'id':'fixture','request':'只改S03，先停顿再抬头，不拆信','scope':'S03','mode':'linked',
               'base_hash': app.digest(self.project), 'status':'running','events':[],'usage':[]}
        run.update(extra or {})
        proposal = {'changes':[self.change], 'summary':'仅S03动作变慢。',
            'checks':[{'item':'不拆信','result':'pass','evidence':'封口完整，没有拆开。'}]}
        calls = [('read_project',{}),('read_skill',{'name':'linked-revision'}),('propose_changes',proposal)]
        iterator = iter(calls)
        def fake(messages, key, model):
            name, args = next(iterator)
            return {'role':'assistant','content':None,'tool_calls':[{'id':name,'type':'function','function':{'name':name,'arguments':json.dumps(args,ensure_ascii=False)}}]}, {}
        app.agent_run(run, self.project, 'test-only-not-a-key', 'fixture-model', responder or fake)
        return run

    def test_local_revision_leaves_s01_s02_exact(self):
        original = copy.deepcopy(self.project)
        shots = app.validate_changes(self.project,[self.change],'S03','linked')
        self.assertEqual(shots[:2],self.project['shots'][:2])
        self.assertEqual(self.project, original)

    def test_out_of_scope_rejected(self):
        with self.assertRaisesRegex(ValueError,'越界'):
            app.validate_changes(self.project,[self.project['shots'][0]],'S03','linked')

    def test_image_mode_cannot_change_script(self):
        with self.assertRaisesRegex(ValueError,'单项'):
            app.validate_changes(self.project,[self.change],'S03','image')

    def test_image_mode_accepts_only_image(self):
        change=copy.deepcopy(self.project['shots'][2]);change['image_prompt']+=' 保持自然构图。'
        shots=app.validate_changes(self.project,[change],'S03','image')
        self.assertEqual(shots[2]['script'],self.project['shots'][2]['script'])

    def test_duplicate_id_rejected(self):
        with self.assertRaisesRegex(ValueError,'重复'):
            app.validate_changes(self.project,[self.change,self.change],'all','linked')

    def test_invalid_fields_rejected(self):
        self.change['extra']='not allowed'
        with self.assertRaisesRegex(ValueError,'字段'):
            app.validate_changes(self.project,[self.change],'S03','linked')

    def test_empty_content_rejected(self):
        self.change['script']=' '
        with self.assertRaisesRegex(ValueError,'为空'):
            app.validate_changes(self.project,[self.change],'S03','linked')

    def test_storyboard_requires_three_shots(self):
        self.project['shots']=[]
        with self.assertRaisesRegex(ValueError,'至少'):
            app.validate_changes(self.project,[self.change],'all','storyboard')

    def test_harness_fixture_loads_skill_and_does_not_save_project(self):
        run=self.run_fixture()
        self.assertEqual(run['status'],'draft')
        self.assertEqual(run['draft']['unchanged'],['S01','S02'])
        self.assertEqual(run['draft']['loaded_skills'],['linked-revision'])
        self.assertFalse((app.DATA/'project.json').exists())
        record=(app.DATA/'run-fixture.json').read_text()
        self.assertNotIn('test-only-not-a-key',record)

    def test_confirmation_advances_version_and_persists(self):
        run=self.run_fixture();new=app.commit_run(run,self.project)
        app.atomic_json(app.DATA/'project.json',new)
        readback=app.read_project()
        self.assertEqual(readback['version'],4)
        self.assertEqual(readback['shots'][:2],self.project['shots'][:2])
        self.assertEqual(readback['shots'][2],self.change)

    def test_stale_draft_rejected(self):
        run=self.run_fixture();self.project['version']+=1
        with self.assertRaisesRegex(ValueError,'变化'):
            app.commit_run(run,self.project)

    def test_repeat_commit_rejected(self):
        run=self.run_fixture();run['status']='committed'
        with self.assertRaisesRegex(ValueError,'没有可确认'):
            app.commit_run(run,self.project)

    def test_loop_limit_is_bounded(self):
        def fake(*args):
            return {'role':'assistant','content':None,'tool_calls':[{'id':'x','type':'function','function':{'name':'unknown','arguments':'{}'}}]},{}
        run=self.run_fixture(responder=fake)
        self.assertEqual(run['status'],'error')
        self.assertIn('8轮',run['error'])
        self.assertEqual(len(run['usage']),8)

    def test_network_failure_preserves_project(self):
        original=copy.deepcopy(self.project)
        def fake(*args): raise RuntimeError('连接失败')
        run=self.run_fixture(responder=fake)
        self.assertEqual(run['status'],'error')
        self.assertEqual(original,self.project)

    def test_unresolved_conflict_cannot_be_committed(self):
        def fake(*args):
            return {'role':'assistant','content':'拆信与锁定项冲突，请确认创作目标。'},{}
        run=self.run_fixture(responder=fake)
        self.assertEqual(run['status'],'answered')
        with self.assertRaises(ValueError): app.commit_run(run,self.project)

    def test_preferences_survive_fresh_process(self):
        import subprocess, sys, os
        app.save_preferences('风格克制，少用形容词。',0)
        env=dict(os.environ,WORKBENCH_DATA=str(app.DATA))
        output=subprocess.check_output([sys.executable,'-B','-c','import server,json; print(json.dumps(server.read_preferences(),ensure_ascii=False))'],cwd=str(app.ROOT),env=env,text=True)
        self.assertEqual(json.loads(output)['text'],'风格克制，少用形容词。')

    def test_preferences_update_and_delete_change_model_context(self):
        seen=[]
        def fake(messages,*args):
            seen.append(json.loads(messages[1]['content'])['creative_preferences'])
            return {'role':'assistant','content':'测试回复'},{}
        app.save_preferences('旧偏好',0)
        self.run_fixture(responder=fake)
        app.save_preferences('新偏好',1)
        self.run_fixture(responder=fake)
        app.save_preferences('',2)
        self.run_fixture(responder=fake)
        self.assertEqual(seen,['旧偏好','新偏好',''])
        self.assertNotIn('旧偏好',(app.DATA/'preferences.json').read_text())
        self.assertNotIn('新偏好',(app.DATA/'preferences.json').read_text())

    def test_preference_change_invalidates_draft(self):
        run=self.run_fixture()
        app.save_preferences('少用细节',0)
        with self.assertRaisesRegex(ValueError,'偏好已变化'):
            app.commit_run(run,self.project)

    def test_stale_preferences_edit_rejected(self):
        app.save_preferences('新内容',0)
        with self.assertRaisesRegex(ValueError,'其他窗口'):
            app.save_preferences('旧窗口',0)

    def test_long_preferences_rejected(self):
        with self.assertRaises(ValueError): app.save_preferences('长'*2001,0)

    def test_preference_update_waits_for_running_task(self):
        app.RUNS['test-running']={'status':'running'}
        try:
            with self.assertRaisesRegex(ValueError,'任务结束'):
                app.save_preferences('新内容',0)
        finally: app.RUNS.pop('test-running')

    # ---- v2.0 字段级锁定 ----
    LOCK_SV = ['script', 'video_prompt']

    def test_locked_fields_allow_permitted_changes(self):
        shots = app.validate_changes(self.project, [self.change], 'S03', 'linked', self.LOCK_SV)
        self.assertEqual(shots[2]['image_prompt'], self.project['shots'][2]['image_prompt'])
        self.assertEqual(shots[2]['script'], self.change['script'])

    def test_locked_field_change_rejected_with_location(self):
        self.change['image_prompt'] += ' 女孩抬头望向窗边。'
        with self.assertRaisesRegex(ValueError, r'字段锁定.*S03.*image_prompt'):
            app.validate_changes(self.project, [self.change], 'S03', 'linked', self.LOCK_SV)

    def test_locked_fields_block_new_shot(self):
        new = dict(self.change, id='S04')
        with self.assertRaisesRegex(ValueError, '不允许新增镜头'):
            app.validate_changes(self.project, [new], 'all', 'linked', self.LOCK_SV)

    def test_image_mode_cannot_add_new_shot(self):
        # v1.0 漏洞：单项模式 + 全部镜头时可新增镜头并写入全部字段
        new = dict(self.change, id='S04')
        with self.assertRaisesRegex(ValueError, '不允许新增镜头'):
            app.validate_changes(self.project, [new], 'all', 'image')

    def test_normalize_allowed_fields(self):
        self.assertEqual(app.normalize_allowed_fields('linked', None), list(app.FIELDS))
        self.assertEqual(app.normalize_allowed_fields('image', ['script']), ['image_prompt'])
        self.assertEqual(app.normalize_allowed_fields('storyboard', ['script']), list(app.FIELDS))
        self.assertEqual(app.normalize_allowed_fields('linked', ['video_prompt', 'script', 'script']), ['script', 'video_prompt'])
        for bad in ([], ['unknown'], 'script', [1]):
            with self.assertRaises(ValueError): app.normalize_allowed_fields('linked', bad)
        with self.assertRaisesRegex(ValueError, '必须允许修改剧本'):
            app.normalize_allowed_fields('script', ['video_prompt'])

    def test_harness_rejects_locked_edit_then_accepts_fix(self):
        bad = copy.deepcopy(self.change); bad['image_prompt'] += ' 女孩抬头望向窗边。'
        checks = [{'item': '不拆信', 'result': 'pass', 'evidence': '封口完整，没有拆开。'}]
        calls = iter([('read_project', {}), ('read_skill', {'name': 'linked-revision'}),
                      ('propose_changes', {'changes': [bad], 'summary': '误改生图', 'checks': checks}),
                      ('propose_changes', {'changes': [self.change], 'summary': '仅改剧本和视频', 'checks': checks})])
        seen = []
        def fake(messages, key, model):
            seen.append(copy.deepcopy(messages))
            name, args = next(calls)
            return {'role': 'assistant', 'content': None, 'tool_calls': [{'id': name + str(len(seen)), 'type': 'function',
                    'function': {'name': name, 'arguments': json.dumps(args, ensure_ascii=False)}}]}, {}
        run = self.run_fixture({'allowed_fields': self.LOCK_SV}, responder=fake)
        context = json.loads(seen[0][1]['content'])
        self.assertEqual(context['allowed_fields'], self.LOCK_SV)
        self.assertEqual(context['locked_fields'], ['title', 'image_prompt'])
        feedback = json.loads(seen[3][-1]['content'])
        self.assertFalse(feedback['ok']); self.assertIn('image_prompt', feedback['error'])
        self.assertEqual(run['status'], 'draft')
        self.assertEqual(run['draft']['locked_fields'], ['title', 'image_prompt'])
        self.assertTrue(any(e['title'] == 'Harness · 字段锁定校验通过' for e in run['events']))

    def test_commit_revalidates_locked_fields(self):
        run = self.run_fixture({'allowed_fields': self.LOCK_SV})
        self.assertEqual(run['status'], 'draft')
        run['draft']['changes'][0]['image_prompt'] += ' 被篡改。'
        with self.assertRaisesRegex(ValueError, '字段锁定'):
            app.commit_run(run, self.project)


if __name__ == '__main__':
    unittest.main(verbosity=2)
