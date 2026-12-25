"""Local culinary icon coverage: generated references must be locally served.

No network, no inference of icon semantics, household icons out of scope.
The approved P0 assets are vendored byte-for-byte; future snapshots must not
reference missing non-empty files. Intentional empty icon remains compatible.
"""

import hashlib
import json
import re
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ICONS = ROOT / "assets" / "icons"
EXPECTED = {
    "avocat.svg": "a4f33eb7d71c4c9bb94666274cbec3f607d2087285be47c03df64f150c4d7964",
    "mayonnaise.svg": "ba8fa9bd0502cdd50891d0b216eda2b6fcfc86121a9e3b9c9b87a44c3fefcd22",
    "nori.svg": "fab23bdcd478f8e82a4bb27b0bed908a488e9738f53deb638293f8e839beb33f",
    "patate-douce.svg": "97e2b350aeccb8153da244274196942facbd9014b7fa5924f9736a863b1ac37c",
    "pate-a-pizza.svg": "06ea782838afeb0c0eab8a7dc9e334a32cd353ac195227b4f615947c5facc50d",
}
LICENSE_SHA256 = "2832b240f03a38e3f271420a9019b294913193ab98425326f38c2f2303528afe"
SAFE_FILENAME = re.compile(r"[a-z0-9-]+\.svg")


def unresolved_icons(entries, icons_dir):
    errors = []
    for row in entries:
        icon = row.get("icon")
        if icon == "":
            continue
        if (
            not isinstance(icon, str)
            or not SAFE_FILENAME.fullmatch(icon)
            or not (icons_dir / icon).is_file()
        ):
            errors.append((row.get("slug"), icon))
    return errors


class LocalCulinaryIconTests(unittest.TestCase):
    def test_nonempty_culinary_snapshot_paths_exist_locally(self):
        snapshot = json.loads((ROOT / "data" / "cookigram-catalog.json").read_text(encoding="utf-8"))
        self.assertGreater(len(snapshot["ingredients"]), 0)
        self.assertEqual(
            unresolved_icons(snapshot["ingredients"], ICONS),
            [],
            "Vendor approved assets; do not hand-edit the generated catalog.",
        )

    def test_unresolved_paths_and_intentional_empty_icon(self):
        with tempfile.TemporaryDirectory() as temporary:
            icons = Path(temporary)
            (icons / "avocat.svg").write_text("<svg/>", encoding="utf-8")
            entries = [
                {"slug": "avocat", "icon": "avocat.svg"},
                {"slug": "nori", "icon": "nori.svg"},
                {"slug": "fallback", "icon": ""},
                {"slug": "unsafe", "icon": "../outside.svg"},
                {"slug": "bad-type", "icon": 2},
                {"slug": "missing"},
            ]
            self.assertEqual(
                unresolved_icons(entries, icons),
                [("nori", "nori.svg"), ("unsafe", "../outside.svg"), ("bad-type", 2), ("missing", None)],
            )
            (icons / "nori.svg").write_text("<svg/>", encoding="utf-8")
            self.assertEqual(
                unresolved_icons(entries[:3], icons),
                [],
            )

    def test_approved_assets_match_pinned_bytes_xml_and_precache(self):
        worker = (ROOT / "sw.js").read_text(encoding="utf-8")
        for name, digest in EXPECTED.items():
            with self.subTest(asset=name):
                body = (ICONS / name).read_bytes()
                self.assertEqual(hashlib.sha256(body).hexdigest(), digest)
                self.assertLess(len(body), 2048)
                svg = ET.fromstring(body)
                self.assertEqual(svg.tag, "{http://www.w3.org/2000/svg}svg")
                self.assertEqual(svg.attrib.get("viewBox"), "0 0 32 32")
                self.assertEqual(worker.count(f'"./assets/icons/{name}"'), 1)

    def test_upstream_license_notice_preserved(self):
        license_bytes = (ROOT / "assets" / "licenses" / "CookiGram-MIT.txt").read_bytes()
        self.assertEqual(hashlib.sha256(license_bytes).hexdigest(), LICENSE_SHA256)
