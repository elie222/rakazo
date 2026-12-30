"""Hit-test fake AT-SPI trees the way Chromium, Gecko, Qt and GTK 4 report them."""

import importlib.util
import pathlib
import random
import sys
import types
import unittest

SCRIPT = pathlib.Path(__file__).with_name("point-linux.py").resolve()


class Enum:
    def __init__(self, *names):
        for name in names:
            setattr(self, name, name)


Atspi = types.SimpleNamespace(
    CoordType=Enum("WINDOW", "SCREEN"),
    Role=Enum(
        "DOCUMENT_WEB", "FRAME", "PASSWORD_TEXT", "HEADING", "ENTRY", "PUSH_BUTTON", "TOOL_BAR",
        "TABLE", "TABLE_ROW", "TABLE_CELL", "LIST", "LIST_ITEM", "LABEL", "PANEL", "PAGE_TAB_LIST",
    ),
    StateType=Enum("SHOWING", "VISIBLE"),
    Text=types.SimpleNamespace(get_text=lambda text, start, end: text.text[start:end]),
)

SCALE = 1.6667


class Node:
    calls = 0

    def __init__(self, role, name, box, children=(), toolkit=None, text=None, hit=None, showing=True, version="", visible=True):
        self.role, self.name, self.box, self.children = role, name, box, list(children)
        self.hit = hit or box
        self.parent = None
        self.toolkit = toolkit
        self.version = version
        self.text = text
        self.showing = showing
        self.visible = visible
        for child in self.children:
            child.parent = self

    def get_state_set(self):
        return types.SimpleNamespace(contains=lambda state: {"SHOWING": self.showing, "VISIBLE": self.visible}[state])

    def get_role(self):
        return self.role

    def get_role_name(self):
        return self.role.lower().replace("_", " ")

    def get_name(self):
        return self.name

    def get_description(self):
        return ""

    def get_text_iface(self):
        return self if self.text is not None else None

    def get_text(self):
        return self

    def get_character_count(self):
        return len(self.text)

    def get_document_iface(self):
        return None

    def get_relation_set(self):
        return []

    def get_component_iface(self):
        return self

    def get_extents(self, _coords):
        Node.calls += 1
        x, y, width, height = self.box
        return types.SimpleNamespace(x=x, y=y, width=width, height=height)

    def get_accessible_at_point(self, x, y, _coords):
        for child in reversed(self.children):
            cx, cy, width, height = child.hit
            if cx <= x < cx + width and cy <= y < cy + height:
                return child
        return None

    def get_child_count(self):
        return len(self.children)

    def get_child_at_index(self, index):
        return self.children[index]

    def get_parent(self):
        return self.parent

    def get_application(self):
        return self

    def get_toolkit_name(self):
        return self.toolkit

    def get_toolkit_version(self):
        return self.version


class FileIcon:
    def get_file(self):
        return types.SimpleNamespace(get_path=lambda: "/opt/files/icon.png")


class Gio:
    FileIcon = FileIcon

    class DesktopAppInfo:
        @staticmethod
        def search(text):
            return [["org.example.Files.desktop"]] if text == "files" else []

        @staticmethod
        def new(name):
            if name != "org.example.Files.desktop":
                raise TypeError("constructor returned NULL")
            return types.SimpleNamespace(get_display_name=lambda: "Files", get_icon=FileIcon)


def load():
    gi = types.ModuleType("gi")
    gi.require_version = lambda *_: None
    repository = types.ModuleType("gi.repository")
    repository.Atspi = Atspi
    repository.Gio = Gio
    sys.modules.update({"gi": gi, "gi.repository": repository})
    spec = importlib.util.spec_from_file_location("point_linux", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


point = load()
TOPLEVEL = point.toplevel


def view(role, name, box, k, children=()):
    return Node(role, name, box, children, hit=tuple(value * k for value in box))


def browser(toolkit):
    k = SCALE if toolkit == "Chromium" else 1
    document = Node(
        "DOCUMENT_WEB",
        "Mail",
        (0, 146, 1254, 1260),
        [
            Node("HEADING", "Inbox", (79, 225, 1096, 77)),
            Node("ENTRY", "Search mail", (79, 346, 668, 48), text="draft reply"),
            Node("PUSH_BUTTON", "Send", (79, 536, 79, 36)),
        ],
    )
    toolbar = view(
        "TOOL_BAR",
        "",
        (0, 0, 752, 160),
        k,
        [view("PUSH_BUTTON", "Reload", (78, 46, 34, 35), k), view("PUSH_BUTTON", "Forward", (90, 120, 30, 30), k)],
    )
    return Node("FRAME", "Mail - Chromium", (0, 0, 752, 844), [document, toolbar], toolkit)


def hit(window, x, y, scale=SCALE):
    point.toplevel = lambda _request, _reply: window
    return point.hit({"id": 1, "wayland": True, "scale": scale, "x": x, "y": y})


def guard(window, x, y, width, height):
    point.toplevel = lambda _request, _reply: window
    return point.guard({"id": 1, "wayland": True, "scale": SCALE, "x": x, "y": y, "width": width, "height": height})


def shifted(role, name, box, children=(), by=(0, 0), **rest):
    x, y, width, height = box
    return Node(role, name, box, children, hit=(x + by[0], y + by[1], width, height), **rest)


def rows(count, top=40, height=20, order=None, gap=0):
    order = order or list(range(count))
    return [
        shifted("TABLE_ROW", f"Row {index}", (10, top + index * (height + gap), 600, height), by=(0, -97))
        for index in order
    ]


def window(children, toolkit="Gecko"):
    return Node("FRAME", "App", (0, 0, 800, 80000), children, toolkit)


def leaf(reply):
    return reply["chain"][0] if reply.get("chain") else None


def near(test, box, expected):
    for key, value in zip(("x", "y", "width", "height"), expected):
        test.assertAlmostEqual(box[key], value, places=1)


class ChromiumAtFractionalScale(unittest.TestCase):
    def test_hit_tests_the_window_in_device_pixels(self):
        reply = hit(browser("Chromium"), 100, 130)
        self.assertEqual(reply["chain"][0]["name"], "Forward")

    def test_divides_only_the_document_and_its_descendants(self):
        button, document = hit(browser("Chromium"), 60, 330)["chain"]
        self.assertEqual((button["name"], document["role"]), ("Send", "document web"))
        near(self, button["frame"], (47.4, 321.6, 47.4, 21.6))
        near(self, document["frame"], (0, 87.6, 752.4, 756))
        reload, toolbar = hit(browser("Chromium"), 90, 60)["chain"]
        self.assertEqual(reload["name"], "Reload")
        self.assertEqual(reload["frame"], {"x": 78, "y": 46, "width": 34, "height": 35})
        self.assertEqual(toolbar["frame"], {"x": 0, "y": 0, "width": 752, "height": 160})
        self.assertEqual(hit(browser("Chromium"), 100, 160)["chain"][0]["name"], "Inbox")

    def test_reads_text_through_the_text_interface(self):
        entry = hit(browser("Chromium"), 100, 220)["chain"][0]
        self.assertEqual((entry["name"], entry["value"]), ("Search mail", "draft reply"))

    def test_leaves_other_toolkits_and_bad_scales_alone(self):
        for toolkit, scale in (("Gecko", SCALE), ("Chromium", "2")):
            send = hit(browser(toolkit), 100, 560, scale)["chain"][0]
            self.assertEqual(send["name"], "Send")
            self.assertEqual(send["frame"], {"x": 79, "y": 536, "width": 79, "height": 36})


class OwnHitTest(unittest.TestCase):
    def test_ignores_a_wrong_at_point_and_uses_the_extents(self):
        cells = [shifted("TABLE_CELL", f"Cell {index}", (20 + index * 100, 50, 100, 30), by=(-60, 37)) for index in range(5)]
        app = window([shifted("TABLE", "Files", (10, 40, 600, 400), cells, by=(25, -30))], "Qt")
        for index in range(5):
            reply = hit(app, 70 + index * 100, 60)
            self.assertEqual(leaf(reply)["name"], f"Cell {index}")
            self.assertEqual(reply["chain"][1]["name"], "Files")

    def test_skips_hidden_subtrees_that_overlap_the_shown_one(self):
        hidden = Node("DOCUMENT_WEB", "Old tab", (0, 100, 800, 700), [Node("PUSH_BUTTON", "Ghost", (10, 110, 200, 40))], showing=False)
        shown = Node("DOCUMENT_WEB", "New tab", (0, 100, 800, 700), [Node("PUSH_BUTTON", "Real", (10, 110, 200, 40))])
        tabs = Node("PAGE_TAB_LIST", "", (0, 0, 800, 800), [shown, hidden])
        self.assertEqual(leaf(hit(window([tabs]), 50, 120))["name"], "Real")

    def test_finds_a_row_past_index_512_without_scanning_every_row(self):
        table = Node("TABLE", "Big", (0, 0, 800, 80000), rows(3000))
        Node.calls = 0
        reply = hit(window([table]), 300, 40 + 2000 * 20 + 5)
        self.assertEqual(leaf(reply)["name"], "Row 2000")
        self.assertLess(Node.calls, 200)

    def test_falls_back_to_a_full_scan_when_children_are_unordered(self):
        order = list(range(3000))
        random.Random(7).shuffle(order)
        table = Node("TABLE", "Big", (0, 0, 800, 80000), rows(3000, order=order))
        for target in (0, 600, 2999):
            self.assertEqual(leaf(hit(window([table]), 300, 40 + target * 20 + 5))["name"], f"Row {target}")

    def test_returns_what_a_full_scan_returns_when_a_late_child_overlaps(self):
        tooltip = Node("TOOL_TIP", "Tooltip", (300, 40 + 50 * 20, 200, 20))
        table = Node("TABLE", "Big", (0, 0, 800, 80000), rows(200) + [tooltip])
        self.assertEqual(leaf(hit(window([table]), 350, 40 + 50 * 20 + 5))["name"], "Tooltip")
        self.assertEqual(leaf(hit(window([table]), 100, 40 + 50 * 20 + 5))["name"], "Row 50")

    def test_finds_the_window_among_many_frames_and_apps(self):
        frames = [Node("FRAME", f"Popup {index}", (0, 0, 10, 10), showing=False) for index in range(100)]
        shown = Node("FRAME", "Main", (0, 0, 10, 10))
        app = Node("APPLICATION", "app", (0, 0, 0, 0), frames + [shown])
        app.get_process_id = lambda: 42
        others = [Node("APPLICATION", f"other {index}", (0, 0, 0, 0)) for index in range(300)]
        for other in others:
            other.get_process_id = lambda: 7
        desktop = Node("DESKTOP", "", (0, 0, 0, 0), others + [app])
        point.Atspi.get_desktop = lambda _index: desktop
        self.assertIs(TOPLEVEL({"pid": 42, "title": "Main"}, {}), shown)

    def test_tells_an_app_without_a_tree_from_a_window_it_cannot_single_out(self):
        def status(pid, title, frames):
            app = Node("APPLICATION", "app", (0, 0, 0, 0), frames)
            app.get_process_id = lambda: 42
            point.Atspi.get_desktop = lambda _index: Node("DESKTOP", "", (0, 0, 0, 0), [app])
            reply = {}
            TOPLEVEL({"pid": pid, "title": title}, reply)
            return reply.get("status")

        twins = [Node("FRAME", "Notes", (0, 0, 10, 10)) for _ in range(2)]
        self.assertEqual(status(7, "Notes", twins), "unsupported")
        self.assertEqual(status(42, "Notes", []), "unsupported")
        self.assertEqual(status(42, "Other", twins), "error")
        self.assertEqual(status(42, "Notes", twins), "ambiguous")

    def test_reaches_every_item_of_a_band_with_mixed_heights(self):
        items = []
        for row in range(40):
            for column in range(4):
                height = (30, 80, 50, 20)[(row + column) % 4]
                items.append(Node("LIST_ITEM", f"{row}.{column}", (column * 100, row * 100, 90, height)))
        grid = Node("LIST", "Icons", (0, 0, 400, 4000), items)
        for item in items:
            x, y, width, height = item.box
            for py in (y + 1, y + height - 1):
                self.assertEqual(leaf(hit(window([grid]), x + width // 2, py))["name"], item.name)
        self.assertEqual(leaf(hit(window([grid]), 395, 1550))["name"], "Icons")

    def test_skips_hidden_siblings_that_overlap_the_visible_one(self):
        children = rows(200)
        for index in (120, 121):
            children.insert(index, Node("TABLE_ROW", f"Stale {index}", (10, 40 + 119 * 20, 600, 60), showing=False))
        table = Node("TABLE", "Big", (0, 0, 800, 80000), children)
        self.assertEqual(leaf(hit(window([table]), 300, 40 + 119 * 20 + 5))["name"], "Row 119")
        small = Node("LIST", "Small", (0, 0, 800, 400), [Node("LABEL", "Seen", (0, 0, 100, 40)), Node("LABEL", "Hidden", (0, 0, 100, 40), showing=False)])
        self.assertEqual(leaf(hit(window([small]), 50, 20))["name"], "Seen")

    def test_selects_every_cell_of_a_gecko_table_whose_rows_are_not_marked_showing(self):
        cells = [["Region", "Q3", "Q4"], ["EU", "32,000", "41,500"], ["US", "58,200", "63,900"]]
        lefts, widths = (41, 112, 177), (68, 63, 63)
        table_rows = []
        for row, texts in enumerate(cells):
            top = 266 + row * 37
            row_cells = [
                Node("TABLE_CELL", "", (lefts[column], top, widths[column], 35), text=texts[column], showing=row == 2)
                for column in range(3)
            ]
            table_rows.append(Node("TABLE_ROW", "", (41, top, 198, 35), row_cells, text="\ufffc" * 3, showing=row == 2))
        table = Node("TABLE", "", (41, 266, 199, 109), table_rows, text="\ufffc" * 3)
        ghost = Node("PUSH_BUTTON", "Ghost", (41, 266, 199, 109), showing=False, visible=False)
        document = Node("DOCUMENT_WEB", "Notes", (0, 80, 752, 764), [table, ghost])
        app = window([document])
        for row, texts in enumerate(cells):
            for column, text in enumerate(texts):
                reply = hit(app, lefts[column] + 10, 266 + row * 37 + 12)
                self.assertEqual((leaf(reply)["role"], leaf(reply)["value"]), ("table cell", text))
                self.assertNotIn("\ufffc", str(reply["chain"]))
        self.assertEqual(leaf(hit(app, 400, 600))["role"], "document web")

    def test_drops_object_replacement_characters_from_text(self):
        row = Node("TABLE_ROW", "\ufffc", (0, 0, 300, 30), text="\ufffc\ufffc")
        self.assertEqual(leaf(hit(window([row]), 10, 10)), {"role": "table row", "frame": {"x": 0, "y": 0, "width": 300, "height": 30}})

    def test_returns_the_container_for_a_gap_between_children(self):
        table = Node("TABLE", "Big", (0, 0, 800, 80000), rows(3000, gap=4))
        self.assertEqual(leaf(hit(window([table]), 300, 40 + 1500 * 24 + 21))["name"], "Big")

    def test_descends_trees_deeper_than_any_cap(self):
        node = Node("PUSH_BUTTON", "Deep", (0, 0, 50, 50))
        for depth in range(150):
            node = Node("PANEL", f"Level {depth}", (0, 0, 100 + depth, 100 + depth), [node])
        reply = hit(window([node]), 10, 10)
        self.assertEqual((leaf(reply)["name"], len(reply["chain"])), ("Deep", 8))

    def test_refuses_a_password_field_found_by_the_walk(self):
        form = Node("PANEL", "", (0, 0, 400, 200), [Node("PASSWORD_TEXT", "Password", (10, 10, 200, 30), text="hunter2")])
        self.assertEqual(hit(window([form], "Qt"), 50, 20)["chain"], [{"protected": True}])

    def test_reports_a_stalled_app_instead_of_a_coarser_element(self):
        clock = [0.0]

        def stall(_coords):
            clock[0] += 0.3
            raise TimeoutError()

        stuck = Node("PUSH_BUTTON", "Stuck", (0, 0, 50, 50))
        stuck.get_extents = stall
        app = window([Node("PANEL", "", (0, 0, 400, 200), [stuck])])
        point.time = types.SimpleNamespace(monotonic=lambda: clock[0])
        try:
            with self.assertRaises(point.Stalled):
                hit(app, 10, 10)
        finally:
            point.time = __import__("time")


class Gtk4WithoutContainerOffsets(unittest.TestCase):
    def tree(self, *extra):
        cells = [Node("TABLE_CELL", f"L-0{index}", (0, 111 + index * 32, 300, 32)) for index in range(3)]
        content = Node("PANEL", "", (0, 0, 640, 820), [Node("TABLE", "", (0, 100, 600, 400), cells), *extra])
        return Node("FRAME", "Pick", (0, 0, 640, 820), [content], "GTK", version="4.24.2")

    def test_offers_the_whole_window_because_child_positions_are_unknown(self):
        self.assertEqual(hit(self.tree(), 30, 160, None)["chain"], [])

    def test_refuses_a_region_of_it_while_it_shows_a_password_field(self):
        secret = Node("PASSWORD_TEXT", "Password", (0, 700, 300, 34), [Node("LABEL", "hunter2", (0, 0, 10, 10))])
        self.assertFalse(guard(self.tree(), 0, 0, 100, 100)["protected"])
        reply = guard(self.tree(secret), 0, 0, 100, 100)
        self.assertTrue(reply["protected"])
        self.assertNotIn("hunter2", str(reply))


class ProtectedFieldsInARegion(unittest.TestCase):
    def test_refuses_incomplete_accessibility_reads(self):
        def failed(*args):
            raise RuntimeError("unavailable")

        for method in ("get_child_count", "get_child_at_index", "get_state_set"):
            with self.subTest(method=method):
                field = Node("PASSWORD_TEXT", "Password", (10, 10, 30, 30))
                app = window([field])
                setattr(field if method == "get_state_set" else app, method, failed)
                self.assertTrue(guard(app, 0, 0, 100, 100)["protected"])

    def test_refuses_only_a_region_that_touches_a_password_field(self):
        field = Node("PASSWORD_TEXT", "Password", (200, 200, 150, 30))
        form = Node("PANEL", "", (0, 100, 800, 400), [Node("LABEL", "Sign in", (200, 150, 150, 30)), field])
        app = window([form])
        self.assertTrue(guard(app, 0, 0, 1000, 1000)["protected"])
        self.assertTrue(guard(app, 340, 220, 50, 50)["protected"])
        self.assertFalse(guard(app, 400, 100, 300, 300)["protected"])
        self.assertFalse(guard(app, 0, 600, 800, 200)["protected"])

    def test_looks_inside_gecko_rows_that_are_visible_but_not_marked_showing(self):
        field = Node("PASSWORD_TEXT", "Password", (50, 270, 100, 30), showing=False)
        row = Node("TABLE_ROW", "", (41, 266, 198, 35), [field], showing=False)
        gone = Node("PANEL", "", (41, 400, 198, 35), [Node("PASSWORD_TEXT", "Old", (50, 400, 100, 30))], showing=False, visible=False)
        app = window([Node("DOCUMENT_WEB", "Notes", (0, 80, 752, 764), [row, gone])])
        self.assertTrue(guard(app, 40, 260, 200, 50)["protected"])
        self.assertFalse(guard(app, 40, 390, 200, 60)["protected"])

    def test_compares_a_chromium_page_in_device_pixels(self):
        app = browser("Chromium")
        app.children[0].children.append(Node("PASSWORD_TEXT", "Password", (79, 600, 600, 48)))
        self.assertTrue(guard(app, 50, 365, 100, 10)["protected"])
        self.assertFalse(guard(app, 50, 600, 100, 40)["protected"])

    def test_refuses_a_region_with_more_fields_than_it_can_check(self):
        many = [Node("LABEL", str(index), (0, 0, 10, 10)) for index in range(point.MAX_GUARD)]
        self.assertTrue(guard(window(many), 0, 0, 100, 100)["protected"])


class ApplicationNames(unittest.TestCase):
    def test_reads_the_name_and_icon_from_the_desktop_entry_or_leaves_them_out(self):
        known = {"id": 1, "status": "ok", "name": "Files", "icon": "/opt/files/icon.png"}
        self.assertEqual(point.app_info({"id": 1, "appId": "org.example.Files"}), known)
        self.assertEqual(point.app_info({"id": 1, "appId": "files"}), known)
        self.assertEqual(point.app_info({"id": 2, "appId": "unknown"}), {"id": 2, "status": "ok"})


if __name__ == "__main__":
    unittest.main()
