import hashlib
import importlib.util
import io
import json
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

CLI_PATH = Path(__file__).resolve().parents[2] / "cli" / "clipdock.py"


def load_cli(config_dir: Path):
    os.environ["CLIPDOCK_CONFIG_DIR"] = str(config_dir)
    spec = importlib.util.spec_from_file_location("clipdock_test", CLI_PATH)
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


class TestRedClipperCli(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.cfg_dir = self.root / "cfg"
        self.data_dir = self.root / "bench_data"
        os.environ["REDCLIPPER_SKIP_BROWSER_SCAN"] = "1"
        self.rc = load_cli(self.cfg_dir)

    def tearDown(self) -> None:
        os.environ.pop("CLIPDOCK_CONFIG_DIR", None)
        os.environ.pop("REDCLIPPER_SKIP_BROWSER_SCAN", None)
        self.tmp.cleanup()

    def test_config_set_and_save_note_and_creator_full_fields(self) -> None:
        cfg = self.rc.save_config({"data_dir": str(self.data_dir), "default_scope": "auto"})
        self.assertEqual(cfg["data_dir"], str(self.data_dir.resolve()))

        note_rec = {
            "note_id": "6a9d6e5700000000250376f0",
            "url": "https://www.xiaohongshu.com/explore/6a9d6e5700000000250376f0",
            "type": "视频",
            "title": "Claude Code 自动工作流实操",
            "content": "保姆级教程 #Claude[话题]#",
            "tag_list": ["Claude", "工作流"],
            "liked_count": 2500,
            "collected_count": 1800,
            "comment_count": 90,
            "share_count": 120,
            "create_time": 1765958400000,
            "update_time": 1765962000000,
            "ip_location": "广东",
            "user.user_id": "5e539a000000000001008331",
            "user.url": "https://www.xiaohongshu.com/user/profile/5e539a000000000001008331",
            "user.nickname": "演示作者",
            "user.red_id": "demo_xhs_1",
            "user.fans_count": 88000,
            "user.interaction_count": 210000,
            "user.desc": "AI 工程",
            "note_cover": "https://sns-img-bd.xhscdn.com/cover.jpg",
            "duration": 55,
            "video_play_url": "https://sns-video-bd.xhscdn.com/video.mp4",
            "video_transcript": "大家好",
            "collected_at": 1765965600000,
        }
        res = self.rc.save_note_to_dir(cfg, note_rec, scope_choice="auto")
        self.assertEqual(res["action"], "added")
        self.assertEqual(res["account_scope"], "默认分组")
        self.assertEqual(self.rc.detect_data_mode(self.data_dir), "folder")
        self.assertTrue(Path(res["raw_path"]).is_file())

        cases = json.loads((self.data_dir / "cases.json").read_text(encoding="utf-8"))
        self.assertEqual(len(cases), 1)
        saved = cases[0]
        self.assertEqual(saved["id"], "xhs:6a9d6e5700000000250376f0")
        self.assertEqual(saved["author_fans"], 88000)
        self.assertEqual(saved["share_count"], 120)
        self.assertEqual(saved["duration_sec"], 55)
        self.assertEqual(saved["video_transcript"], "大家好")

        # Update preserves starred flag
        cases[0]["starred"] = True
        self.rc.atomic_json(self.data_dir / "cases.json", cases)
        note_rec["liked_count"] = 3000
        res2 = self.rc.save_note_to_dir(cfg, note_rec, scope_choice="auto")
        self.assertEqual(res2["action"], "updated")
        cases2 = json.loads((self.data_dir / "cases.json").read_text(encoding="utf-8"))
        self.assertEqual(cases2[0]["metrics"]["likes"], 3000)
        self.assertTrue(cases2[0]["starred"])

        # Save creator with all 19 fields
        creator_rec = {
            "user_id": "5e539a000000000001008331",
            "url": "https://www.xiaohongshu.com/user/profile/5e539a000000000001008331",
            "pgy_url": "https://pgy.xiaohongshu.com/solar/pre-trade/blogger-detail/5e539a000000000001008331",
            "nickname": "演示作者",
            "avatar": "https://sns-avatar-qc.xhscdn.com/a.jpg",
            "red_id": "demo_xhs_1",
            "fans_count": 88000,
            "gender": "女",
            "desc": "AI 工程实战",
            "interaction_count": 210000,
            "follows_count": 99,
            "ip_location": "广东",
            "profession_tag": "开发者",
            "location_tag": "深圳",
            "birthday_tag": "水瓶座",
            "college_tag": "示例大学",
            "note_count": 42,
            "collected_at": 1765965600000,
        }
        cres = self.rc.save_creator_to_dir(cfg, creator_rec, scope_choice="auto")
        self.assertEqual(cres["action"], "added")
        self.assertEqual(cres["account_scope"], "默认分组")
        creators = json.loads((self.data_dir / "creators.json").read_text(encoding="utf-8"))
        self.assertEqual(creators[0]["profession_tag"], "开发者")
        self.assertEqual(creators[0]["college_tag"], "示例大学")
        self.assertEqual(creators[0]["notes_count"], 42)
        self.assertEqual(creators[0]["group"], "默认分组")

    def test_kv_import_and_native_messaging_protocol(self) -> None:
        self.rc.save_config({"data_dir": str(self.data_dir)})
        kv_text = (
            "笔记ID：6a9d6e5700000000250376f1\n"
            "笔记链接：https://www.xiaohongshu.com/explore/6a9d6e5700000000250376f1\n"
            "笔记标题：即梦AI视频工作流\n"
            "点赞量：5.2万\n"
            "粉丝数：1.2万\n"
        )
        blocks = self.rc.parse_kv_blocks(kv_text, "note")
        self.assertEqual(len(blocks), 1)
        self.assertEqual(blocks[0]["title"], "即梦AI视频工作流")

        req = {"action": "ping", "payload": {}}
        raw = json.dumps(req).encode("utf-8")
        framed = struct.pack("<I", len(raw)) + raw
        out_buf = io.BytesIO()
        in_stream = mock.MagicMock()
        in_stream.buffer = io.BytesIO(framed)
        out_stream = mock.MagicMock()
        out_stream.buffer = out_buf
        with mock.patch.object(sys, "stdin", in_stream), mock.patch.object(sys, "stdout", out_stream):
            self.rc.run_native_host()
        out_bytes = out_buf.getvalue()
        resp_len = struct.unpack("<I", out_bytes[:4])[0]
        resp_obj = json.loads(out_bytes[4 : 4 + resp_len].decode("utf-8"))
        self.assertTrue(resp_obj["ok"])
        self.assertEqual(resp_obj["data"]["config"]["data_dir"], str(self.data_dir.resolve()))
        self.assertIn("disk_version", resp_obj["data"])
        self.assertIsInstance(resp_obj["data"]["recent"], list)

    def test_three_way_sync_lookup_recent_scope_and_ad_preserve(self) -> None:
        inst = self.root / "ext_install"
        inst.mkdir()
        (inst / "manifest.json").write_text(json.dumps({"version": "0.9.9"}), encoding="utf-8")
        cfg = self.rc.save_config(
            {
                "data_dir": str(self.data_dir),
                "install_dir": str(inst),
                "available_scopes": ["主号", "副号"],
                "default_scope": "副号",
            }
        )

        # CLI import omitting --scope inherits default_scope from config.json
        note_json = self.root / "note.json"
        note_json.write_text(
            json.dumps(
                {
                    "note_id": "6a9d6e5700000000250376aa",
                    "url": "https://www.xiaohongshu.com/explore/6a9d6e5700000000250376aa",
                    "title": "普通效率文章",
                    "content": "日常记录",
                    "liked_count": 120,
                }
            ),
            encoding="utf-8",
        )
        rc_code = self.rc.main(["import", "--type", "note", "--file", str(note_json), "--ad", "--brand", "示例品牌"])
        self.assertEqual(rc_code, 0)

        # ping sees disk_version and recent item
        ping_resp = self.rc.handle_native_request({"action": "ping", "payload": {}})
        self.assertTrue(ping_resp["ok"])
        self.assertEqual(ping_resp["data"]["disk_version"], "0.9.9")
        self.assertEqual(ping_resp["data"]["mode"], "folder")
        self.assertEqual(len(ping_resp["data"]["recent"]), 1)
        self.assertEqual(ping_resp["data"]["recent"][0]["accountScope"], "副号")

        # lookup_item returns saved state including ad metadata
        lk = self.rc.handle_native_request(
            {
                "action": "lookup_item",
                "payload": {"kind": "note", "id": "6a9d6e5700000000250376aa"},
            }
        )
        self.assertTrue(lk["data"]["exists"])
        self.assertEqual(lk["data"]["accountScope"], "副号")
        self.assertTrue(lk["data"]["isAdSample"])
        self.assertEqual(lk["data"]["brandName"], "示例品牌")

        # Re-saving without is_ad_sample/brand_name (floating bar behavior) preserves ad metadata
        upd = self.rc.handle_native_request(
            {
                "action": "save_note",
                "payload": {
                    "record": {
                        "note_id": "6a9d6e5700000000250376aa",
                        "url": "https://www.xiaohongshu.com/explore/6a9d6e5700000000250376aa",
                        "title": "普通效率文章（更新）",
                        "liked_count": 200,
                    },
                    "account_scope": "副号",
                },
            }
        )
        self.assertTrue(upd["ok"])
        lk2 = self.rc.handle_native_request(
            {"action": "lookup_item", "payload": {"kind": "note", "id": "6a9d6e5700000000250376aa"}}
        )
        self.assertTrue(lk2["data"]["isAdSample"])
        self.assertEqual(lk2["data"]["brandName"], "示例品牌")

        # Explicit False clears ad flag (Popup checkbox unchecked)
        self.rc.handle_native_request(
            {
                "action": "save_note",
                "payload": {
                    "record": {
                        "note_id": "6a9d6e5700000000250376aa",
                        "url": "https://www.xiaohongshu.com/explore/6a9d6e5700000000250376aa",
                        "title": "普通效率文章（更新2）",
                    },
                    "account_scope": "主号",
                    "is_ad_sample": False,
                    "brand_name": "",
                },
            }
        )
        lk3 = self.rc.handle_native_request(
            {"action": "lookup_item", "payload": {"kind": "note", "id": "6a9d6e5700000000250376aa"}}
        )
        self.assertFalse(lk3["data"]["isAdSample"])
        self.assertEqual(lk3["data"]["accountScope"], "主号")

        # External deletion from cases.json immediately reflects in lookup_item and list_recent
        self.rc.atomic_json(self.data_dir / "cases.json", [])
        lk4 = self.rc.handle_native_request(
            {"action": "lookup_item", "payload": {"kind": "note", "id": "6a9d6e5700000000250376aa"}}
        )
        self.assertFalse(lk4["data"]["exists"])
        rec_resp = self.rc.handle_native_request({"action": "list_recent", "payload": {"limit": 5}})
        self.assertEqual(rec_resp["data"], [])

    def test_preferences_sync_dynamic_scopes_crud_and_browser_detection(self) -> None:
        # Workbench config: `accounts` holds tracked creators (must NOT pollute account_scopes),
        # while app/store.py VALID_SCOPES defines real account scopes!
        app_dir = self.root / "app"
        app_dir.mkdir(parents=True, exist_ok=True)
        (app_dir / "store.py").write_text(
            'VALID_SCOPES = ("青城 AI", "青城 AIGC", "青城实测")\n',
            encoding="utf-8",
        )
        self.data_dir.mkdir(parents=True, exist_ok=True)
        (self.data_dir / "config.json").write_text(
            json.dumps(
                {
                    "schema": "ai-media-workbench/v2",
                    "accounts": ["某对标博主A", "某对标博主B"],
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        cfg = self.rc.save_config({"data_dir": str(self.data_dir)})
        rc_cfg = self.rc.main(
            [
                "config",
                "set",
                "--default-scope",
                "青城实测",
                "--copy-format",
                "json",
                "--auto-fetch-blogger",
                "false",
                "--number-mode",
                "wan",
                "--json",
            ]
        )
        self.assertEqual(rc_cfg, 0)
        reloaded = self.rc.load_config()
        self.assertEqual(reloaded["default_scope"], "青城实测")
        self.assertEqual(reloaded["preferences"]["copy"]["format"], "json")
        self.assertEqual(reloaded["preferences"]["copy"]["numberMode"], "wan")
        self.assertFalse(reloaded["preferences"]["autoFetchBloggerForNote"])

        ping = self.rc.handle_native_request({"action": "ping", "payload": {}})
        self.assertIn("青城实测", ping["data"]["available_scopes"])
        self.assertNotIn("某对标博主A", ping["data"]["available_scopes"])

        res = self.rc.save_note_to_dir(
            reloaded,
            {"note_id": "6a9d6e5700000000250376cc", "title": "实测新号笔记", "liked_count": 50},
            scope_choice=reloaded["default_scope"],
        )
        self.assertEqual(res["account_scope"], "青城实测")
        got = self.rc.get_item(reloaded, "note", "6a9d6e5700000000250376cc")
        self.assertEqual(got["title"], "实测新号笔记")
        deleted = self.rc.delete_item(reloaded, "note", "6a9d6e5700000000250376cc")
        self.assertTrue(deleted["deleted"])
        self.assertFalse(self.rc.lookup_item(reloaded, "note", "6a9d6e5700000000250376cc")["exists"])

        # Detect Chrome UnpackedExtensions directory
        fake_home = self.root / "fake_home"
        unpacked = fake_home / "Library/Application Support/Google/Chrome/Profile 1/UnpackedExtensions/RedClipper"
        unpacked.mkdir(parents=True)
        (unpacked / "manifest.json").write_text(json.dumps({"version": "0.1.0"}), encoding="utf-8")
        sec_pref = fake_home / "Library/Application Support/Google/Chrome/Profile 1/Secure Preferences"
        sec_pref.write_text(
            json.dumps({"extensions": {"settings": {self.rc.EXTENSION_ID: {"path": str(unpacked)}}}}),
            encoding="utf-8",
        )
        os.environ.pop("REDCLIPPER_SKIP_BROWSER_SCAN", None)
        with mock.patch.object(Path, "home", return_value=fake_home), mock.patch.object(sys, "platform", "darwin"):
            found = self.rc.detect_browser_extension_dirs()
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["path"], str(unpacked.resolve()))
        self.assertEqual(found[0]["version"], "0.1.0")

    def test_ping_survives_permission_error_on_install_dir(self) -> None:
        self.rc.save_config({"data_dir": str(self.data_dir), "install_dir": str(self.root / "protected")})
        orig_is_file = Path.is_file

        def guarded_is_file(path_obj: Path) -> bool:
            if "protected" in str(path_obj):
                raise PermissionError(1, "Operation not permitted")
            return orig_is_file(path_obj)

        with mock.patch.object(Path, "is_file", autospec=True, side_effect=guarded_is_file):
            ping = self.rc.handle_native_request({"action": "ping", "payload": {}})
        self.assertTrue(ping["ok"])
        self.assertEqual(ping["data"]["config"]["data_dir"], str(self.data_dir.resolve()))
        self.assertEqual(ping["data"]["host_version"], self.rc.HOST_VERSION)
        self.assertEqual(ping["data"]["disk_version"], self.rc.HOST_VERSION)
        self.assertFalse(ping["data"]["config"]["preferences"]["autoFetchBloggerForNote"])

    def test_apply_zip_update_verifies_sha256_and_rolls_back_on_mismatch(self) -> None:
        inst = self.root / "ext_install"
        inst.mkdir()
        (inst / "manifest.json").write_text(json.dumps({"version": "0.1.0", "name": "RedClipper"}), encoding="utf-8")
        (inst / "marker.txt").write_text("old", encoding="utf-8")

        new_zip = self.root / "ClipDock-v0.2.0.zip"
        with zipfile.ZipFile(new_zip, "w") as zf:
            zf.writestr("manifest.json", json.dumps({"version": "0.2.0", "name": "RedClipper"}))
            zf.writestr("marker.txt", "new")

        good_sha = self.root / "good.sha256"
        good_sha.write_text(hashlib.sha256(new_zip.read_bytes()).hexdigest() + "  ClipDock-v0.2.0.zip\n")
        bad_sha = self.root / "bad.sha256"
        bad_sha.write_text("0" * 64 + "  ClipDock-v0.2.0.zip\n")

        with self.assertRaises(RuntimeError):
            self.rc.apply_zip_update(inst, "0.2.0", str(new_zip), str(bad_sha))
        self.assertEqual((inst / "marker.txt").read_text(encoding="utf-8"), "old")

        res = self.rc.apply_zip_update(inst, "0.2.0", str(new_zip), str(good_sha))
        self.assertEqual(res["version"], "0.2.0")
        self.assertEqual((inst / "marker.txt").read_text(encoding="utf-8"), "new")
        self.assertEqual(self.rc.get_installed_version(inst), "0.2.0")

    def test_security_validation_for_repo_and_zip_updates(self) -> None:
        with self.assertRaises(ValueError):
            self.rc.save_config({"data_dir": str(self.data_dir), "github_repo": "bad repo/../evil"})

        inst = self.root / "ext_sec"
        inst.mkdir()
        (inst / "manifest.json").write_text(json.dumps({"version": "0.1.0"}), encoding="utf-8")

        with self.assertRaises(RuntimeError) as ctx:
            self.rc.apply_zip_update(
                inst,
                "0.2.0",
                "https://github.com/readercyl/ClipDock/releases/download/v0.2.0/ClipDock-v0.2.0.zip",
                "",
            )
        self.assertIn("SHA-256", str(ctx.exception))

        symlink_zip = self.root / "symlink.zip"
        with zipfile.ZipFile(symlink_zip, "w") as zf:
            info = zipfile.ZipInfo("evil_link")
            info.create_system = 3
            info.external_attr = (0o120777) << 16
            zf.writestr(info, "/etc/passwd")
        with self.assertRaises(RuntimeError):
            self.rc.apply_zip_update(inst, "0.2.0", str(symlink_zip), "")

        slip_zip = self.root / "slip.zip"
        with zipfile.ZipFile(slip_zip, "w") as zf:
            zf.writestr("../escape.txt", "pwn")
        with self.assertRaises(RuntimeError):
            self.rc.apply_zip_update(inst, "0.2.0", str(slip_zip), "")

    def test_native_host_id_correlation_cache_and_ping_scan_gating(self) -> None:
        self.rc.save_config({"data_dir": str(self.data_dir), "default_scope": "auto"})

        with mock.patch.object(
            self.rc,
            "detect_browser_extension_dirs",
            return_value=[{"browser": "Chrome", "profile": "Default", "path": "/tmp/x", "name": "RedClipper"}],
        ) as scan_mock:
            p1 = self.rc.handle_native_request({"action": "ping", "payload": {}})
            self.assertTrue(p1["ok"])
            self.assertEqual(scan_mock.call_count, 0)
            p2 = self.rc.handle_native_request({"action": "ping", "payload": {"include_browser_dirs": True}})
            self.assertTrue(p2["ok"])
            self.assertEqual(scan_mock.call_count, 1)

        miss = self.rc.handle_native_request({"action": "lookup_item", "payload": {"kind": "note", "id": "6a9d6e5700000000250376ff"}})
        self.assertFalse(miss["data"]["exists"])

        saved = self.rc.handle_native_request(
            {
                "action": "save_note",
                "payload": {
                    "record": {
                        "note_id": "6a9d6e5700000000250376ff",
                        "title": "缓存失效验证笔记",
                        "type": "图文",
                        "url": "https://www.xiaohongshu.com/explore/6a9d6e5700000000250376ff",
                    }
                },
            }
        )
        self.assertTrue(saved["ok"])
        self.assertGreaterEqual(len(saved["data"].get("recent", [])), 1)

        hit = self.rc.handle_native_request({"action": "lookup_item", "payload": {"kind": "note", "id": "6a9d6e5700000000250376ff"}})
        self.assertTrue(hit["data"]["exists"])

        def frame(obj: dict) -> bytes:
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            return struct.pack("<I", len(raw)) + raw

        in_buf = io.BytesIO(
            frame({"id": 42, "action": "ping", "payload": {}})
            + frame({"id": 99, "action": "set_config", "payload": {"patch": {"github_repo": "bad/repo/extra"}}})
        )
        out_buf = io.BytesIO()
        fake_stdin = mock.Mock(buffer=in_buf)
        fake_stdout = mock.Mock(buffer=out_buf)
        with mock.patch.object(sys, "stdin", fake_stdin), mock.patch.object(sys, "stdout", fake_stdout):
            self.rc.run_native_host()

        out_buf.seek(0)
        replies = []
        while True:
            hdr = out_buf.read(4)
            if not hdr:
                break
            n = struct.unpack("<I", hdr)[0]
            replies.append(json.loads(out_buf.read(n).decode("utf-8")))
        self.assertEqual(len(replies), 2)
        self.assertTrue(replies[0]["ok"])
        self.assertEqual(replies[0]["id"], 42)
        self.assertFalse(replies[1]["ok"])
        self.assertEqual(replies[1]["id"], 99)

    def test_public_scopes_cli_and_skill_command(self) -> None:
        self.rc.save_config({"data_dir": str(self.data_dir)})
        rc_scopes = self.rc.main(["config", "set", "--scopes", "赛道A，赛道B", "--default-scope", "赛道B", "--json"])
        self.assertEqual(rc_scopes, 0)
        cfg = self.rc.load_config()
        self.assertEqual(cfg["available_scopes"], ["赛道A", "赛道B"])
        self.assertEqual(cfg["default_scope"], "赛道B")

        # Clearing custom scopes safely resets default_scope back to auto
        self.rc.main(["config", "set", "--scopes", "", "--json"])
        cfg2 = self.rc.load_config()
        self.assertNotIn("available_scopes", cfg2)
        self.assertEqual(cfg2["default_scope"], "auto")

        # `redclipper skill` outputs generic SKILL.md without error
        skill_out = io.StringIO()
        with mock.patch.object(sys, "stdout", skill_out):
            rc_skill = self.rc.main(["skill"])
        self.assertEqual(rc_skill, 0)
        self.assertIn("clipdock status --json", skill_out.getvalue())

        # Fresh install_native_host writes public host manifest without legacy qingcheng file
        ext_dir = self.root / "ext_pub"
        (ext_dir / "host").mkdir(parents=True)
        (ext_dir / "manifest.json").write_text(json.dumps({"version": "0.2.0"}), encoding="utf-8")
        (ext_dir / "host" / "SKILL.md").write_text("# Test Skill\n", encoding="utf-8")
        fake_home = self.root / "pub_home"
        with mock.patch.object(Path, "home", return_value=fake_home), mock.patch.object(sys, "platform", "darwin"):
            inst_res = self.rc.install_native_host(extension_dir=str(ext_dir), data_dir=str(self.data_dir), install_skill=True)
        chrome_nm = fake_home / "Library/Application Support/Google/Chrome/NativeMessagingHosts"
        self.assertTrue((chrome_nm / "com.clipdock.host.json").is_file())
        self.assertFalse((chrome_nm / "com.qingcheng.redclipper.json").exists())
        self.assertEqual(Path(inst_res["skill_path"]).name, "SKILL.md")
        self.assertTrue((fake_home / ".agents/skills/clipdock/SKILL.md").is_file())

    def test_sqlite_sync_readonly_sql_import_batch_and_cross_platform_paths(self) -> None:
        cfg = self.rc.save_config({"data_dir": str(self.data_dir), "available_scopes": ["主号", "副号"]})

        batch = self.rc.handle_native_request(
            {
                "action": "import_batch",
                "payload": {
                    "notes": [
                        {
                            "record": {
                                "note_id": "6a9d6e5700000000250376e1",
                                "title": "SQLite 爆款测试",
                                "liked_count": 4200,
                                "share_count": 88,
                            },
                            "account_scope": "主号",
                        }
                    ],
                    "creators": [
                        {
                            "record": {
                                "user_id": "5e539a0000000000010083e1",
                                "nickname": "数据库博主",
                                "fans_count": 12000,
                            },
                            "account_scope": "副号",
                        }
                    ],
                },
            }
        )
        self.assertTrue(batch["ok"])
        self.assertEqual(batch["data"]["synced_notes"], 1)
        self.assertEqual(batch["data"]["synced_creators"], 1)

        db_path = self.data_dir / "clipdock.db"
        self.assertTrue(db_path.is_file())

        # Verify WAL mode is active and incremental note upsert keeps SQLite consistent
        import sqlite3
        with sqlite3.connect(str(db_path)) as conn:
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            self.assertEqual(str(mode).lower(), "wal")

        upd = self.rc.save_note_to_dir(
            cfg,
            {
                "note_id": "6a9d6e5700000000250376e1",
                "title": "SQLite 爆款测试",
                "liked_count": 5600,
                "share_count": 111,
            },
            scope_choice="auto",
        )
        self.assertEqual(upd["action"], "updated")
        qres_upd = self.rc.query_sqlite_readonly(
            cfg, "SELECT id, title, likes, shares, account_scope FROM notes WHERE likes >= 4000;"
        )
        self.assertEqual(qres_upd["count"], 1)
        self.assertEqual(qres_upd["rows"][0]["likes"], 5600)
        self.assertEqual(qres_upd["rows"][0]["shares"], 111)
        self.assertEqual(qres_upd["rows"][0]["account_scope"], "主号")

        # Reject destructive SQL statements
        with self.assertRaises(ValueError):
            self.rc.query_sqlite_readonly(cfg, "DELETE FROM notes")
        with self.assertRaises(ValueError):
            self.rc.query_sqlite_readonly(cfg, "DROP TABLE notes")

        # SQLite snapshot export works via CLI
        snap_db = self.root / "snapshot.db"
        self.assertEqual(self.rc.main(["export", "--format", "sqlite", "--out", str(snap_db)]), 0)
        self.assertTrue(snap_db.is_file())

        # Cross-platform Linux & Windows browser bases resolve cleanly
        with mock.patch.object(sys, "platform", "linux"):
            linux_bases = [name for name, _ in self.rc._chromium_browser_bases()]
            self.assertIn("Chrome", linux_bases)
        with mock.patch.object(sys, "platform", "win32"):
            win_bases = [name for name, _ in self.rc._chromium_browser_bases()]
            self.assertIn("Chrome", win_bases)
            self.assertIn("Microsoft Edge", win_bases)

    def test_douyin_dual_platform_isolation_and_sqlite_migration(self):
        import sqlite3
        cfg = self.rc.load_config()
        data_dir = self.root / "data_dy"
        data_dir.mkdir(parents=True, exist_ok=True)
        cfg["data_dir"] = str(data_dir)
        cfg["save_raw"] = False
        db_path = data_dir / "clipdock.db"

        # Seed a legacy SQLite DB without `platform` column to verify idempotent ALTER TABLE migration
        with sqlite3.connect(str(db_path)) as conn:
            conn.executescript(
                """
                CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
                CREATE TABLE notes (
                    id TEXT PRIMARY KEY, note_id TEXT, url TEXT, note_type TEXT, title TEXT, content TEXT,
                    account_scope TEXT, author TEXT, author_uid TEXT, likes INTEGER, collects INTEGER,
                    comments INTEGER, shares INTEGER, fans_count INTEGER, image_count INTEGER, duration_sec INTEGER,
                    published_at TEXT, captured_at TEXT, updated_at TEXT, is_ad_sample INTEGER DEFAULT 0,
                    brand_name TEXT, raw_json TEXT NOT NULL
                );
                CREATE TABLE creators (
                    id TEXT PRIMARY KEY, platform_uid TEXT, profile_url TEXT, name TEXT, xhs_id TEXT,
                    gender TEXT, ip_location TEXT, bio TEXT, account_scope TEXT, fans_count INTEGER,
                    likes_saves_count INTEGER, following_count INTEGER, captured_at TEXT, updated_at TEXT,
                    raw_json TEXT NOT NULL
                );
                """
            )

        dy_note = self.rc.save_note_to_dir(
            cfg,
            {
                "platform": "douyin",
                "note_id": "7456123456789012345",
                "url": "https://www.douyin.com/video/7456123456789012345",
                "type": "视频",
                "title": "抖音测试作品",
                "content": "完整抖音正文 #AI",
                "liked_count": 321,
                "collected_count": 55,
                "comment_count": 12,
                "share_count": 7,
                "user.nickname": "同昵称作者",
                "user.user_id": "MS4wLjABAAAAdy001",
            },
            scope_choice="默认分组",
        )
        self.assertEqual(dy_note["id"], "dy:7456123456789012345")

        dy_creator = self.rc.save_creator_to_dir(
            cfg,
            {
                "platform": "douyin",
                "sec_uid": "MS4wLjABAAAAdy001",
                "douyin_uid": "123456",
                "url": "https://www.douyin.com/user/MS4wLjABAAAAdy001",
                "nickname": "同昵称作者",
                "red_id": "dy_acc_01",
                "fans_count": 8800,
                "interaction_count": 45000,
                "note_count": 42,
            },
            scope_choice="默认分组",
        )
        self.assertEqual(dy_creator["id"], "dy_creator:MS4wLjABAAAAdy001")

        # Same nickname on XHS must NOT collide with Douyin creator
        xhs_creator = self.rc.save_creator_to_dir(
            cfg,
            {
                "platform": "xiaohongshu",
                "user_id": "5e539a000000000001008331",
                "url": "https://www.xiaohongshu.com/user/profile/5e539a000000000001008331",
                "nickname": "同昵称作者",
                "red_id": "xhs_acc_01",
            },
            scope_choice="默认分组",
        )
        self.assertEqual(xhs_creator["id"], "creator:5e539a000000000001008331")
        self.assertEqual(xhs_creator["action"], "added")

        look_dy = self.rc.lookup_item(cfg, "note", "7456123456789012345", "https://www.douyin.com/video/7456123456789012345")
        self.assertTrue(look_dy["exists"])
        self.assertEqual(look_dy["id"], "dy:7456123456789012345")

        look_dy_c = self.rc.lookup_item(cfg, "creator", "MS4wLjABAAAAdy001", "https://www.douyin.com/user/MS4wLjABAAAAdy001")
        self.assertTrue(look_dy_c["exists"])
        self.assertEqual(look_dy_c["id"], "dy_creator:MS4wLjABAAAAdy001")

        # Confirm SQLite migration added `platform` column and indexed both platforms
        q = self.rc.query_sqlite_readonly(cfg, "SELECT id, platform FROM notes WHERE platform = 'douyin'")
        self.assertEqual(q["count"], 1)
        self.assertEqual(q["rows"][0]["id"], "dy:7456123456789012345")

        # Confirm Douyin KV parsing works
        kv_notes = self.rc.parse_kv_blocks(
            "作品ID：7456999999999999999\n作品链接：https://www.douyin.com/video/7456999999999999999\n作品标题：KV抖音\n作者昵称：李四\n点赞量：500\n",
            "note",
        )
        self.assertEqual(len(kv_notes), 1)
        self.assertEqual(kv_notes[0]["note_id"], "7456999999999999999")

        kv_creators = self.rc.parse_kv_blocks(
            "作者sec_uid：MS4wLjABAAAAkv01\n抖音号：kv_dy\n作者昵称：王五\n达人UID：9988\n获赞：12345\n",
            "creator",
        )
        self.assertEqual(len(kv_creators), 1)
        self.assertEqual(kv_creators[0]["sec_uid"], "MS4wLjABAAAAkv01")
        self.assertEqual(kv_creators[0]["douyin_uid"], "9988")

    def test_workbench_db_sync_and_scopes_detection(self) -> None:
        import sqlite3
        wb_dir = self.root / "wb_data"
        wb_dir.mkdir(parents=True, exist_ok=True)
        (wb_dir / "config.json").write_text(json.dumps({"scopes": ["主赛道", "副赛道"]}), encoding="utf-8")
        wb_db = wb_dir / "workbench.db"
        with sqlite3.connect(str(wb_db)) as conn:
            conn.executescript(
                """
                CREATE TABLE wb_items (
                    table_name TEXT NOT NULL, id TEXT NOT NULL, ref_code TEXT NOT NULL DEFAULT '',
                    account_scope TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0,
                    payload TEXT NOT NULL, PRIMARY KEY (table_name, id)
                );
                """
            )
            conn.execute(
                "INSERT INTO wb_items(table_name,id,ref_code,account_scope,created_at,updated_at,sort_order,payload) VALUES (?,?,?,?,?,?,?,?)",
                ("creators", "dy_creator:MS4wLjABAAAAwb1", "CR-042", "主赛道", "", "", 5, json.dumps({"id": "dy_creator:MS4wLjABAAAAwb1", "ref_code": "CR-042", "starred": True})),
            )
        self.assertEqual(self.rc.detect_data_mode(wb_dir), "workbench")
        self.assertEqual(self.rc.detect_available_scopes(wb_dir), ["主赛道", "副赛道"])

        cfg = self.rc.load_config()
        cfg["data_dir"] = str(wb_dir)
        cfg["save_raw"] = False
        self.rc.save_creator_to_dir(
            cfg,
            {"platform": "douyin", "sec_uid": "MS4wLjABAAAAwb1", "nickname": "WB作者", "fans_count": 1000},
            scope_choice="副赛道",
        )
        with sqlite3.connect(str(wb_db)) as conn:
            row = conn.execute(
                "SELECT ref_code, account_scope, sort_order, payload FROM wb_items WHERE table_name='creators' AND id='dy_creator:MS4wLjABAAAAwb1'"
            ).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row[0], "CR-042")
        self.assertEqual(row[1], "副赛道")
        self.assertEqual(row[2], 5)
        self.assertTrue(json.loads(row[3])["starred"])

        self.rc.delete_item(cfg, "creator", "dy_creator:MS4wLjABAAAAwb1")
        with sqlite3.connect(str(wb_db)) as conn:
            gone = conn.execute(
                "SELECT 1 FROM wb_items WHERE table_name='creators' AND id='dy_creator:MS4wLjABAAAAwb1'"
            ).fetchone()
        self.assertIsNone(gone)


if __name__ == "__main__":
    unittest.main()
