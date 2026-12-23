import json
import os
import sys
import time

MAX_CHAIN = 8
MAX_TEXT = 4000
MAX_LINE = 8192
LINEAR = 64
MAX_GUARD = 2000
STALLED = 0.2


class Stalled(Exception):
    pass


def ask(method, *args, default=None):
    started = time.monotonic()
    try:
        return method(*args)
    except Exception:
        if time.monotonic() - started >= STALLED:
            raise Stalled()
        return default


def emit(reply):
    sys.stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
    sys.stdout.flush()


try:
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
except (ImportError, ValueError):
    Atspi = None


def bounded(text):
    text = (text or "").replace("\ufffc", "").strip()
    return text[:MAX_TEXT] or None


def frame(element, coords, scale=1):
    component = element.get_component_iface() if element is not None else None
    if component is None:
        return None
    extents = ask(component.get_extents, coords)
    if extents is None or extents.width <= 0 or extents.height <= 0:
        return None
    return {
        "x": extents.x / scale,
        "y": extents.y / scale,
        "width": extents.width / scale,
        "height": extents.height / scale,
    }


def describe(element, coords, scale):
    role = element.get_role_name() or "unknown"
    item = {"role": role}
    box = frame(element, coords, scale)
    if box:
        item["frame"] = box
    if element.get_role() in (Atspi.Role.DOCUMENT_WEB, Atspi.Role.FRAME):
        return item
    name = bounded(element.get_name())
    if name:
        item["name"] = name
    description = bounded(element.get_description())
    if description:
        item["description"] = description
    text = element.get_text_iface()
    if text is not None:
        count = min(text.get_character_count(), MAX_TEXT)
        value = bounded(Atspi.Text.get_text(text, 0, count)) if count > 0 else None
        if value and value != name:
            item["value"] = value
    return item


def themed(icon):
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gtk

    found = Gtk.IconTheme.get_default().lookup_by_gicon(icon, 32, 0)
    return found.get_filename() if found else None


def app_info(request):
    reply = {"id": request["id"], "status": "ok"}
    app_id = str(request.get("appId", ""))
    try:
        from gi.repository import Gio

        names = [f"{app_id}.desktop", f"{app_id.lower()}.desktop", *(Gio.DesktopAppInfo.search(app_id) or [[]])[0][:1]]
        for name in names:
            try:
                info = Gio.DesktopAppInfo.new(name)
            except TypeError:
                continue
            reply["name"] = info.get_display_name()
            icon = info.get_icon()
            reply["icon"] = icon.get_file().get_path() if isinstance(icon, Gio.FileIcon) else themed(icon)
            break
    except Exception:
        pass
    return reply


def app_for(pid):
    desktop = Atspi.get_desktop(0)
    matches = []
    for index in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(index)
        if app is not None and app.get_process_id() == pid:
            matches.append(app)
    return matches


def frames_of(apps):
    frames = []
    for app in apps:
        for index in range(app.get_child_count()):
            child = app.get_child_at_index(index)
            if child is not None and child.get_state_set().contains(Atspi.StateType.SHOWING):
                frames.append(child)
    return frames


def toplevel(request, reply):
    shown = [] if Atspi is None else frames_of(app_for(int(request["pid"])))
    if not shown:
        reply["status"] = "unsupported"
        return None
    title = str(request.get("title", ""))
    frames = [item for item in shown if item.get_name() == title] if title else shown
    if len(frames) != 1:
        reply["status"] = "error" if not frames else "ambiguous"
        return None
    return frames[0]


def inside(box, x, y):
    return box is not None and box["x"] <= x < box["x"] + box["width"] and box["y"] <= y < box["y"] + box["height"]


def showing(element, state="SHOWING"):
    states = ask(element.get_state_set)
    return states is not None and states.contains(getattr(Atspi.StateType, state))


def child_at(element, index):
    return ask(element.get_child_at_index, index)


def framed_below(element, index, floor, coords):
    while index > floor:
        box = frame(child_at(element, index), coords)
        if box is not None:
            return index, box
        index -= 1
    return None, None


def last_above(element, count, y, coords):
    lo, hi = 0, count - 1
    probes = []
    while lo < hi:
        mid = (lo + hi + 1) // 2
        index, box = framed_below(element, mid, lo, coords)
        if index is not None:
            probes.append((index, box["y"]))
        if index is None or box["y"] <= y:
            lo = mid
        else:
            hi = index - 1
    probes.sort()
    if any(earlier[1] > later[1] for earlier, later in zip(probes, probes[1:])):
        return None
    after = frame(child_at(element, lo + 1), coords) if lo + 1 < count else None
    _, last = framed_below(element, count - 1, lo, coords)
    if any(box is not None and box["y"] <= y for box in (after, last)):
        return None
    return lo


def ordered(element, count, x, y, coords):
    lo = last_above(element, count, y, coords)
    if lo is None:
        return None
    _, row = framed_below(element, lo, -1, coords)
    if row is None:
        return None
    for index in range(lo, -1, -1):
        child = child_at(element, index)
        box = frame(child, coords)
        if box is None:
            continue
        if box["y"] + box["height"] <= row["y"]:
            return None
        if inside(box, x, y) and showing(child):
            return child
    return None


def among(element, x, y, coords):
    count = ask(element.get_child_count, default=0) or 0
    if count > LINEAR:
        found = ordered(element, count, x, y, coords)
        if found is not None:
            return found
    unshown = None
    for index in reversed(range(count)):
        child = child_at(element, index)
        if child is None or not inside(frame(child, coords), x, y):
            continue
        if showing(child):
            return child
        if unshown is None and showing(child, "VISIBLE"):
            unshown = child
    return unshown


def deepest(element, x, y, coords):
    seen = {element}
    while True:
        found = among(element, x, y, coords)
        if found is None or found in seen:
            return element
        seen.add(found)
        element = found


def touches(box, area):
    if box is None or area is None:
        return True
    return (
        box["x"] < area["x"] + area["width"]
        and area["x"] < box["x"] + box["width"]
        and box["y"] < area["y"] + area["height"]
        and area["y"] < box["y"] + box["height"]
    )


def guarded(window, area, coords, scale):
    stack = [(window, 1)]
    seen = 0
    while stack:
        element, k = stack.pop()
        seen += 1
        if seen > MAX_GUARD or element.get_role() == Atspi.Role.PASSWORD_TEXT:
            return True
        count = ask(element.get_child_count)
        if count is None or count < 0:
            return True
        for index in range(count):
            child = child_at(element, index)
            states = ask(child.get_state_set) if child is not None else None
            if states is None:
                return True
            if not (states.contains(Atspi.StateType.SHOWING) or states.contains(Atspi.StateType.VISIBLE)):
                continue
            inner = scale if child.get_role() == Atspi.Role.DOCUMENT_WEB else k
            if touches(frame(child, coords, inner), area):
                stack.append((child, inner))
    return False


def toolkit_of(window, request):
    app = window.get_application()
    toolkit = app.get_toolkit_name() if app is not None else None
    scale = request.get("scale")
    wayland = bool(request.get("wayland"))
    scale = scale if wayland and toolkit == "Chromium" and isinstance(scale, (int, float)) and 0.5 <= scale <= 8 else None
    gtk4 = toolkit == "GTK" and (app.get_toolkit_version() or "").startswith("4")
    return gtk4, scale, Atspi.CoordType.WINDOW if wayland else Atspi.CoordType.SCREEN


def guard(request):
    reply = {"id": request["id"]}
    window = toplevel(request, reply)
    if window is None:
        return reply
    gtk4, scale, coords = toolkit_of(window, request)
    reply.update(status="ok", protected=guarded(window, None if gtk4 else request, coords, scale or 1))
    return reply


def window_box(request):
    reply = {"id": request["id"]}
    window = toplevel(request, reply)
    if window is None:
        return reply
    box = frame(window, Atspi.CoordType.WINDOW)
    if not box:
        reply["status"] = "error"
        return reply
    reply.update(status="ok", frame=box)
    return reply


def hit(request):
    reply = {"id": request["id"]}
    window = toplevel(request, reply)
    if window is None:
        return reply
    wayland = bool(request.get("wayland"))
    reply["relative"] = wayland
    try:
        window.get_relation_set()
    except Exception:
        pass
    gtk4, scale, coords = toolkit_of(window, request)
    if gtk4:
        reply.update(status="ok", chain=[])
        return reply
    x, y = request["x"], request["y"]
    if not inside(frame(window, coords), x, y):
        reply["status"] = "error"
        return reply
    element = chromium(window, round(x * scale), round(y * scale), coords) if scale else deepest(window, x, y, coords)
    chain = []
    web = None
    outer = -1
    at = element
    seen = set()
    step = 0
    while at is not None and at != window and at not in seen:
        seen.add(at)
        role = at.get_role()
        if role == Atspi.Role.PASSWORD_TEXT:
            reply.update(status="ok", chain=[{"protected": True}])
            return reply
        if role == Atspi.Role.DOCUMENT_WEB:
            web = at if web is None else web
            outer = step
        if len(chain) < MAX_CHAIN:
            chain.append(at)
        at = at.get_parent()
        step += 1
    if at != window:
        reply["status"] = "error"
        return reply
    reply["chain"] = [describe(item, coords, scale if scale and step <= outer else 1) for step, item in enumerate(chain)]
    if web is not None:
        reply["pageTitle"] = bounded(web.get_name()) or ""
        document = web.get_document_iface()
        if document:
            attribute = getattr(document, "get_document_attribute_value", None) or getattr(document, "get_attribute_value", None)
            url = attribute("DocURL") if attribute else None
            if url and len(url) <= 2048:
                reply["pageUrl"] = url
    reply["status"] = "ok"
    return reply


def chromium(window, px, py, coords):
    element = window
    seen = {window}
    while True:
        if element.get_role() == Atspi.Role.DOCUMENT_WEB:
            return deepest(element, px, py, coords)
        component = element.get_component_iface()
        child = ask(component.get_accessible_at_point, px, py, coords) if component else None
        if child is None or child in seen:
            return element
        seen.add(child)
        element = child


def main():
    if Atspi is not None:
        Atspi.init()
        Atspi.set_timeout(250, 1000)
    for line in sys.stdin:
        if len(line) > MAX_LINE:
            continue
        try:
            request = json.loads(line)
            if not isinstance(request, dict) or not isinstance(request.get("id"), int):
                continue
        except ValueError:
            continue
        try:
            if request.get("op") == "hit":
                emit(hit(request))
            elif request.get("op") == "guard":
                emit(guard(request))
            elif request.get("op") == "window":
                emit(window_box(request))
            elif request.get("op") == "app":
                emit(app_info(request))
            else:
                emit({"id": request["id"], "status": "unsupported"})
        except Exception:
            emit({"id": request["id"], "status": "error"})


if __name__ == "__main__":
    os.environ.setdefault("NO_AT_BRIDGE", "1")
    main()
