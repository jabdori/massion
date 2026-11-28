use super::*;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{sel, ClassType, MainThreadMarker};
use objc2_app_kit::{
    NSApplication, NSEventModifierFlags, NSMenu, NSMenuItem, NSStatusItem, NSWindow,
};
use std::cell::RefCell;
use std::future::Future;
use tauri::menu::MenuItemKind;
use tauri::test::{mock_context, noop_assets};

pub(super) struct Effects {
    pub(super) draining: mpsc::Sender<Arc<QuitAttempt>>,
    pub(super) fail_commit: Arc<AtomicBool>,
}

thread_local! {
    static ATTACHED: RefCell<Option<Retained<NSMenu>>> = const { RefCell::new(None) };
    static WINDOW_CALLS: RefCell<Vec<&'static str>> = const { RefCell::new(Vec::new()) };
}

struct Restore<'a>(&'a objc2::runtime::Method, Imp);

impl Drop for Restore<'_> {
    fn drop(&mut self) {
        unsafe { self.0.set_implementation(self.1) };
    }
}

unsafe fn replace_method(class: &AnyClass, selector: Sel, replacement: Imp) -> Restore<'_> {
    let method = class.instance_method(selector).unwrap();
    Restore(method, unsafe { method.set_implementation(replacement) })
}

// Observe the menu that the real tray asks AppKit to pop up, without opening it.
fn attached_menu(app: &AppHandle) -> Option<Retained<NSMenu>> {
    unsafe extern "C-unwind" fn capture(_: &NSStatusItem, _: Sel, menu: *mut NSMenu) {
        if !menu.is_null() {
            ATTACHED.with(|slot| *slot.borrow_mut() = unsafe { Retained::retain(menu) });
        }
    }

    let tray = app.tray_by_id(menu_bar::TRAY_ID).unwrap();
    // The harness owns the AppKit main thread and restores the method before dispatch.
    let _restore = unsafe {
        replace_method(
            NSStatusItem::class(),
            sel!(setMenu:),
            std::mem::transmute(capture as unsafe extern "C-unwind" fn(_, _, _)),
        )
    };
    tray.with_inner_tray_icon(|tray| tray.show_menu()).unwrap();
    ATTACHED.with(|slot| slot.take())
}

type Clock = fn() -> Instant;

fn until<T>(
    app: &mut tauri::App,
    now: Clock,
    what: &str,
    mut observe: impl FnMut() -> Option<T>,
) -> T {
    let deadline = now() + Duration::from_secs(5);
    loop {
        if let Some(value) = observe() {
            return value;
        }
        assert!(now() < deadline, "{what}");
        #[allow(deprecated)]
        app.run_iteration(|_, _| {});
    }
}

fn command<T: Send + 'static>(
    app: &mut tauri::App,
    now: Clock,
    request: impl Future<Output = T> + Send + 'static,
) -> T {
    let (send, receive) = mpsc::channel();
    tauri::async_runtime::spawn(async move {
        send.send(request.await).unwrap();
    });
    until(app, now, "native settings command did not return", || {
        receive.try_recv().ok()
    })
}

fn activate(app: &NSApplication, item: &NSMenuItem) {
    assert_eq!(item.action(), Some(sel!(customAction:)));
    assert!(unsafe {
        app.sendAction_to_from(item.action().unwrap(), item.target().as_deref(), Some(item))
    });
}

fn assert_legacy_settings_available(app: &mut tauri::App, now: Clock) {
    use std::io::{BufRead, BufReader};
    let relay = cannot_start_tests::MockRelay::new();
    let (client, mut peer) = relay.connect_client();
    let handle = app.handle().clone();
    *handle.state::<HostState>().client.lock().unwrap() = Some(client.clone());
    let (send, reply) = mpsc::channel();
    tauri::async_runtime::spawn(async move {
        let _ = send.send(desktop_settings(handle).await);
    });
    let mut line = String::new();
    BufReader::new(&mut peer).read_line(&mut line).unwrap();
    let request: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(request["path"], "/desktop/settings");
    let legacy = serde_json::json!({
        "installedVersion": "0.9.0", "notifications": false,
        "restartRequired": false, "restartStatus": "idle", "update": "unknown",
        "showMenuBarItem": true
    });
    writeln!(
        peer,
        "{}",
        serde_json::json!({
            "id": request["id"], "status": 200, "body": legacy.to_string()
        })
    )
    .unwrap();
    let reply = until(
        app,
        now,
        "relay settings must return while the preference path is blocked",
        || reply.try_recv().ok(),
    )
    .unwrap();
    let view: Value = serde_json::from_str(&reply).unwrap();
    assert!(
        view.get("showMenuBarItem").is_none(),
        "an older screen must not render an incompatible switch"
    );
    let mut expected = legacy;
    expected.as_object_mut().unwrap().remove("showMenuBarItem");
    assert_eq!(view, expected);
    client.disconnect();
    *app.state::<HostState>().client.lock().unwrap() = None;
}

// Tao uses the same selector for show and focus. Simulate visibility and
// minimization at the AppKit boundary so all three Tauri calls are observable.
fn trace_window_calls() -> [Restore<'static>; 5] {
    type WindowAction = unsafe extern "C-unwind" fn(&NSWindow, Sel, *mut AnyObject);
    type WindowQuery = unsafe extern "C-unwind" fn(&NSWindow, Sel) -> Bool;
    type Activate = unsafe extern "C-unwind" fn(&NSApplication, Sel, Bool);
    unsafe extern "C-unwind" fn order(_: &NSWindow, _: Sel, _: *mut AnyObject) {
        WINDOW_CALLS.with(|calls| calls.borrow_mut().push("order front"));
    }
    unsafe extern "C-unwind" fn restore(_: &NSWindow, _: Sel, _: *mut AnyObject) {
        WINDOW_CALLS.with(|calls| calls.borrow_mut().push("deminiaturize"));
    }
    unsafe extern "C-unwind" fn minimized(_: &NSWindow, _: Sel) -> Bool {
        Bool::new(WINDOW_CALLS.with(|calls| !calls.borrow().contains(&"deminiaturize")))
    }
    unsafe extern "C-unwind" fn visible(_: &NSWindow, _: Sel) -> Bool {
        Bool::new(WINDOW_CALLS.with(|calls| calls.borrow().contains(&"order front")))
    }
    unsafe extern "C-unwind" fn focus(_: &NSApplication, _: Sel, _: Bool) {
        WINDOW_CALLS.with(|calls| calls.borrow_mut().push("activate"));
    }
    unsafe {
        [
            replace_method(
                NSWindow::class(),
                sel!(makeKeyAndOrderFront:),
                std::mem::transmute(order as WindowAction),
            ),
            replace_method(
                NSWindow::class(),
                sel!(deminiaturize:),
                std::mem::transmute(restore as WindowAction),
            ),
            replace_method(
                NSWindow::class(),
                sel!(isMiniaturized),
                std::mem::transmute(minimized as WindowQuery),
            ),
            replace_method(
                NSWindow::class(),
                sel!(isVisible),
                std::mem::transmute(visible as WindowQuery),
            ),
            replace_method(
                NSApplication::class(),
                sel!(activateIgnoringOtherApps:),
                std::mem::transmute(focus as Activate),
            ),
        ]
    }
}

pub(crate) fn run(now: Clock) {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() == Some(std::ffi::OsStr::new("--menu-scenario")) {
        let scenario = args.next().unwrap().into_string().unwrap();
        run_scenario(&scenario, args.next().unwrap().into(), now);
        return;
    }
    for scenario in ["migration", "saved-off", "default"] {
        // Every AppKit scenario can be stopped by a parent that owns its temporary files.
        let directory = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--menu-scenario", scenario])
            .arg(directory.path())
            .spawn()
            .unwrap();
        let mut exit = None;
        let status = recovery::wait_for_child_until(now() + Duration::from_secs(20), now, || {
            exit = child.try_wait()?;
            Ok(exit)
        });
        if status.is_err() {
            let _ = child.kill();
            let _ = recovery::wait_for_child_until(now() + Duration::from_secs(2), now, || {
                child.try_wait()
            });
        }
        status.unwrap_or_else(|error| panic!("{scenario} native scenario did not finish: {error}"));
        assert!(exit.unwrap().success(), "{scenario} native scenario failed");
    }
}

fn run_scenario(scenario: &str, data_dir: PathBuf, now: Clock) {
    let mtm = MainThreadMarker::new().unwrap();
    let preference = data_dir.join("menu-bar-item.json");
    let notifications = data_dir.join("notifications.json");
    let legacy: &[u8] = match scenario {
        "migration" => br#"{"notifications":true,"showMenuBarItem":false}"#,
        "saved-off" => br#"{"notifications":true,"showMenuBarItem":true}"#,
        _ => br#"{"notifications":false}"#,
    };
    std::fs::write(&notifications, legacy).unwrap();
    if scenario == "saved-off" {
        std::fs::write(&preference, b"false\n").unwrap();
    }
    let (drain, draining) = mpsc::channel();
    let (dispatched, dispatch_state) = mpsc::channel();
    let (resume_lookup, pause_lookup) = mpsc::channel();
    let fail_commit = Arc::new(AtomicBool::new(false));
    let mut app = build_desktop(
        mock_context(noop_assets()),
        HostState {
            menu_test: Some(Effects {
                draining: drain,
                fail_commit: fail_commit.clone(),
            }),
            ..HostState::default()
        },
        |app| {
            tauri::window::WindowBuilder::new(app, WINDOW_LABEL)
                .visible(false)
                .build()?;
            Ok(())
        },
        move |_| {
            assert!(
                MainThreadMarker::new().is_none(),
                "the preference path is resolved off the main thread"
            );
            pause_lookup
                .recv_timeout(Duration::from_secs(10))
                .expect("the harness resumes path lookup");
            Ok(data_dir)
        },
    )
    .unwrap();
    app.on_menu_event(move |_, event| {
        if event.id() == menu_bar::OPEN_ITEM_ID {
            dispatched
                .send(WINDOW_CALLS.with(|calls| !calls.borrow().is_empty()))
                .unwrap();
        }
    });
    #[allow(deprecated)]
    app.run_iteration(|_, _| {});
    if scenario == "default" {
        assert_legacy_settings_available(&mut app, now);
    }
    let _ = resume_lookup.send(());
    let handle = app.handle().clone();
    let startup = command(&mut app, now, {
        let handle = handle.clone();
        async move { desktop_menu_bar_item(handle).await }
    })
    .expect("desktop startup starts the native settings owner");
    let present = || handle.tray_by_id(menu_bar::TRAY_ID).is_some();
    if scenario != "default" {
        assert!(!startup, "{scenario} must use the saved off value");
        assert!(!present(), "a disabled startup does not build the item");
        assert_eq!(
            std::fs::read(&preference).unwrap(),
            b"false\n",
            "{scenario} must persist off"
        );
        assert_eq!(std::fs::read(&notifications).unwrap(), legacy);
        return;
    }
    assert!(startup, "missing menu preference defaults to on");
    assert!(present(), "startup installs the tray");

    handle
        .tray_by_id(menu_bar::TRAY_ID)
        .unwrap()
        .with_inner_tray_icon(|tray| {
            let mtm = MainThreadMarker::new().unwrap();
            let image = tray
                .ns_status_item()
                .unwrap()
                .button(mtm)
                .unwrap()
                .image()
                .unwrap();
            assert!(image.isTemplate());
            assert_eq!(image.size(), objc2_foundation::NSSize::new(18.0, 18.0));
            let mut widths: Vec<_> = image
                .representations()
                .iter()
                .map(|rep| rep.pixelsWide())
                .collect();
            widths.sort_unstable();
            assert_eq!(
                widths,
                [18, 36],
                "the status item image contains both raster scales"
            );
        })
        .unwrap();

    let native = NSApplication::sharedApplication(mtm);
    let app_quit = application_menu(&app, &native);
    let menu = attached_menu(&handle).expect("tray builder attaches a menu to the status item");
    let items = menu.itemArray();
    assert_eq!(items.len(), 3);
    let open = items.objectAtIndex(0);
    let separator = items.objectAtIndex(1);
    let quit = items.objectAtIndex(2);
    let copy: Value =
        serde_json::from_str(include_str!("../../../docs/product/screens/copy.ko.json")).unwrap();
    assert_eq!(
        open.title().to_string(),
        copy["ui.desktop.menu-bar.open"]["ko"].as_str().unwrap()
    );
    assert!(separator.isSeparatorItem());
    assert_eq!(
        quit.title().to_string(),
        copy["ui.desktop.menu-bar.quit"]["ko"].as_str().unwrap()
    );

    let trace = trace_window_calls();
    activate(&native, &open);
    let ran_inline = until(
        &mut app,
        now,
        "Open did not reach the registered menu handler",
        || dispatch_state.try_recv().ok(),
    );
    assert!(
        !ran_inline,
        "Open returned before invoking the window operation"
    );
    until(&mut app, now, "Open did not call the Tauri window", || {
        WINDOW_CALLS.with(|calls| (!calls.borrow().is_empty()).then_some(()))
    });
    assert_eq!(
        WINDOW_CALLS.with(|calls| calls.take()),
        ["order front", "deminiaturize", "order front", "activate"],
        "Open runs show, unminimize, and set_focus through Tauri"
    );
    drop(trace);

    for (item, message) in [
        (&quit, "tray Quit did not call the product quit entry point"),
        (
            &app_quit,
            "application Quit did not call the same product quit entry point",
        ),
    ] {
        activate(&native, item);
        let attempt = until(&mut app, now, message, || draining.try_recv().ok());
        let state = handle.state::<HostState>();
        let mut quit = state.quit.lock().unwrap();
        assert!(is_current_quit(&quit, &attempt));
        assert!(!attempt.restart);
        *quit = QuitState::Idle;
    }
    drop(items);
    drop(menu);

    let save = |app: &mut tauri::App, value| {
        let handle = handle.clone();
        command(app, now, async move {
            desktop_save_menu_bar_item(handle, value).await
        })
    };
    assert!(save(&mut app, true).unwrap());
    fail_commit.store(true, Ordering::SeqCst);
    assert!(save(&mut app, false).is_err());
    assert!(present(), "a rejected disable keeps the original item");
    assert_eq!(
        std::fs::read(&preference).unwrap(),
        b"true\n",
        "a rejected disable keeps the stored on value"
    );
    fail_commit.store(false, Ordering::SeqCst);
    assert!(!save(&mut app, false).unwrap());
    assert!(!present(), "turning off the menu removes the status item");
    assert_eq!(std::fs::read(&preference).unwrap(), b"false\n");

    fail_commit.store(true, Ordering::SeqCst);
    assert!(save(&mut app, true).is_err());
    assert!(!present(), "a rejected enable removes the uncommitted tray");
    assert_eq!(
        std::fs::read(&preference).unwrap(),
        b"false\n",
        "a rejected enable keeps the stored off value"
    );
    fail_commit.store(false, Ordering::SeqCst);

    assert!(save(&mut app, true).unwrap());
    assert!(
        present(),
        "turning the menu back on installs the status item"
    );
    assert_eq!(std::fs::read(&preference).unwrap(), b"true\n");
    assert_eq!(std::fs::read(&notifications).unwrap(), legacy);
    assert!(!save(&mut app, false).unwrap());
}

fn application_menu(app: &tauri::App, native: &NSApplication) -> Retained<NSMenuItem> {
    fn collect_quit_items(menu: &NSMenu, items: &mut Vec<Retained<NSMenuItem>>) {
        for item in menu.itemArray().iter() {
            if let Some(submenu) = item.submenu() {
                collect_quit_items(&submenu, items);
            } else if item.action() == Some(sel!(terminate:))
                || item.keyEquivalent().to_string() == "q"
                || item.title().to_string().starts_with("Quit ")
            {
                items.push(item);
            }
        }
    }

    let menu = app.menu().unwrap();
    let MenuItemKind::Submenu(application) = &menu.items().unwrap()[0] else {
        panic!("application submenu")
    };
    let Some(MenuItemKind::MenuItem(item)) = application.get(quit_menu::QUIT_ITEM_ID) else {
        panic!("custom item in the application submenu")
    };
    assert_eq!(item.text().unwrap(), "Quit Massion");
    assert!(item.is_enabled().unwrap());

    let menu = native.mainMenu().unwrap();
    let mut quit_items = Vec::new();
    collect_quit_items(&menu, &mut quit_items);
    assert_eq!(quit_items.len(), 1, "exactly one native quit item");
    let item = quit_items.pop().unwrap();
    assert_eq!(item.title().to_string(), "Quit Massion");
    assert_eq!(
        item.action(),
        Some(sel!(customAction:)),
        "the item emits a Muda menu event"
    );
    assert_eq!(
        item.keyEquivalent().to_string(),
        "q",
        "the installed shortcut is Q"
    );
    assert_eq!(
        item.keyEquivalentModifierMask(),
        NSEventModifierFlags::Command,
        "the installed modifier is Command"
    );
    item
}
