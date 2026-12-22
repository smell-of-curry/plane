// Copyright (c) 2023-present Plane Software, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import XCTest

final class NavigationTests: XCTestCase {
    let app = XCUIApplication()

    override func setUpWithError() throws {
        continueAfterFailure = false
        app.terminate()
        if name.contains("testDemo") {
            _ = try fixture(name.contains("Unavailable") ? "reset?unavailable" : "reset?signedout")
            app.launch()
            let welcome = app.descendants(matching: .any).matching(
                NSPredicate(format: "label CONTAINS[c] %@", "Try a demo")
            ).firstMatch
            guard welcome.waitForExistence(timeout: 40) else {
                capture("missing-signin")
                XCTFail("App state \(app.state.rawValue). Sign-in never appeared. \(app.debugDescription)")
                return
            }
            return
        }
        // Relaunch preserves Keychain drafts. Exercise pending sends in their own room.
        let reset = name.contains("testQANotification") ? "reset?notice" : "reset"
        _ = try fixture(name.contains("testSendingWhileChangingScreens") ? "reset?delayed" : reset)
        app.launch()
        guard app.tabBars.firstMatch.waitForExistence(timeout: 40) else {
            capture("missing-tabs")
            XCTFail("App state \(app.state.rawValue). Tabs never appeared. \(app.debugDescription)")
            return
        }
    }

    override func tearDownWithError() throws {
        if let run = testRun, run.failureCount > 0 || run.unexpectedExceptionCount > 0 {
            capture("failure-" + name)
        }
    }

    func fixture(_ path: String) throws -> [String: Int] {
        let address = URL(string: "http://127.0.0.1:8765/" + path)!
        return try JSONDecoder().decode([String: Int].self, from: Data(contentsOf: address))
    }

    func capture(_ name: String) {
        let image = XCTAttachment(data: XCUIScreen.main.screenshot().pngRepresentation, uniformTypeIdentifier: "public.png")
        image.name = name
        image.lifetime = .keepAlways
        add(image)
    }

    func record(_ text: String) {
        print(text)
        let result = XCTAttachment(string: text)
        result.name = "measurement"
        result.lifetime = .keepAlways
        add(result)
    }

    func tab(_ label: String) {
        app.tabBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", label)).firstMatch.tap()
    }

    func find(_ label: String, type: XCUIElement.ElementType = .any) -> XCUIElement {
        let item = app.descendants(matching: type).matching(
            NSPredicate(format: "label CONTAINS[c] %@", label)
        ).firstMatch
        XCTAssertTrue(item.waitForExistence(timeout: 8), "Missing \(label)\n\(app.debugDescription)")
        return item
    }

    func visible(_ item: XCUIElement) {
        let displayed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: item)
        XCTAssertEqual(XCTWaiter.wait(for: [displayed], timeout: 8), .completed, app.debugDescription)
    }

    func belowHeader(_ control: XCUIElement) {
        visible(control)
        let bottom = app.navigationBars.firstMatch.frame.maxY
        record("\(control.label) y = \(control.frame.minY), navigation ends at \(bottom)")
        XCTAssertGreaterThan(bottom, 0)
        XCTAssertGreaterThanOrEqual(control.frame.minY, bottom - 1, "\(control.label) intersects the navigation bar")
    }

    func testRepeatedTabSwitches() throws {
        tab("Your work")
        let heading = find("Assigned to you")
        visible(find("Check the preview"))
        let original = heading.frame.minY
        XCTAssertLessThan(original, app.frame.height / 3)
        let initial = try fixture("counts")
        for _ in 0..<3 {
            tab("Projects")
            tab("People")
            tab("Home")
            tab("Your work")
            XCTAssertEqual(heading.frame.minY, original, accuracy: 2)
            visible(find("Check the preview"))
        }
        let repeated = try fixture("counts")
        record("Tab requests \(initial) -> \(repeated), assignments y = \(original)")
        XCTAssertEqual(initial, repeated, "Returning to a fresh tab caused network traffic")
        _ = try fixture("publish")
        visible(find("Revised preview"))
        XCTAssertEqual(heading.frame.minY, original, accuracy: 2)
        capture("your-work")
    }

    func testQANotification() throws {
        tab("Your work")
        find("Arcade needs a decision").tap()
        belowHeader(find("Question sent to a lead"))
        visible(find("What to test"))
        find("Review and answer", type: .button).tap()
        visible(find("Which rewards are available?"))
        XCTAssertFalse(try fixture("counts").keys.contains { $0.hasPrefix("POST team/qa/") })
    }

    func testReviewChecklist() throws {
        tab("Your work")
        find("Arcade update").tap()
        belowHeader(find("Waiting for a lead"))
        visible(find("What to test"))
        visible(find("Open the shop."))
        capture("review-checklist")
        find("Mobile", type: .button).tap()
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Open the shop.'")).firstMatch.exists)
        find("Tap a covered tile.", type: .button).tap()
        let expectationText = find("Only one tile turns over.")
        if !expectationText.isHittable { app.swipeUp() }
        visible(expectationText)
        XCTAssertTrue(find("If it goes wrong").exists)
        capture("review-steps")
        XCTAssertFalse(app.buttons["Start check"].exists)
        XCTAssertFalse(try fixture("counts").keys.contains { $0.hasPrefix("POST team/qa/") })
    }

    func testProjectNavigation() throws {
        tab("Projects")
        find("Server Updates").tap()
        let search = find("Find a module")
        belowHeader(search)
        XCTAssertTrue(find("1 of 3 complete").isHittable)
        XCTAssertFalse(try fixture("counts").keys.contains { $0.hasSuffix("/issues/") || $0.hasSuffix("/states/") })
        capture("modules")
        search.tap()
        search.typeText("Invent")
        find("Inventory").tap()
        belowHeader(find("Find work by title"))
        visible(find("Filtered task"))
        capture("board")
        find("Filter by module").tap()
        let filter = find("Inventory", type: .button)
        belowHeader(filter)
        filter.tap()
        find("All modules", type: .button).tap()
        visible(find("Open task"))
        app.navigationBars.firstMatch.buttons.firstMatch.tap()
        visible(find("All work items"))
        find("All work items").tap()
        visible(find("Open task"))
    }

    // Simulator can expose an accessibility keyboard below the screen when a
    // hardware keyboard is attached. Existence alone cannot validate this layout.
    @discardableResult
    func waitForKeyboard(visible: Bool) -> CGRect? {
        let bounds = app.frame
        let deadline = Date(timeIntervalSinceNow: 6)
        repeat {
            let frame = app.keyboards.allElementsBoundByIndex.map { $0.frame }.first {
                $0.intersection(bounds).height > 120 && $0.maxY <= bounds.maxY + 5
            }
            if (frame != nil) == visible { return frame }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
        } while Date() < deadline
        let frames = app.keyboards.allElementsBoundByIndex.map { $0.frame }
        record("Expected keyboard visible \(visible), frames \(frames), screen \(bounds)")
        XCTFail("Unexpected software keyboard visibility")
        return nil
    }

    // XCTest may omit the QuickType strip in app.keyboards. Use iOS's
    // keyboard notification for the top edge, plus a separate hit-test of the
    // actual software keyboard. Never accept an off-screen or missing frame.
    func keyboardGap(_ input: XCUIElement, _ keys: CGRect) throws -> CGFloat {
        let deadline = Date(timeIntervalSinceNow: 5)
        var top = 0
        repeat {
            top = try fixture("keyboard")["top"] ?? 0
            if top > 0 { break }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.1))
        } while Date() < deadline
        let reported = CGFloat(top)
        record("System keyboard top \(reported), key grid \(keys.minY)")
        XCTAssertGreaterThan(reported, app.frame.height / 3)
        XCTAssertTrue((-2...70).contains(keys.minY - reported))
        // A keyboard element can exist while UIKit and the composer are still
        // moving. Require two consecutive, stationary, unobstructed frames.
        let settledBy = Date(timeIntervalSinceNow: 5)
        var previous = CGRect.null
        repeat {
            let frame = input.frame
            let gap = reported - frame.maxY
            if !frame.isEmpty && (-2...20).contains(gap) && !previous.isNull &&
                abs(previous.maxY - frame.maxY) < 1 && abs(previous.height - frame.height) < 1 {
                XCTAssertTrue(input.isHittable)
                return gap
            }
            previous = frame
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
        } while Date() < settledBy
        XCTFail("Composer did not settle above keyboard at \(reported). Last frame \(previous)")
        return reported - previous.maxY
    }

    func testChat() throws {
        tab("People")
        find("All set for the demo").tap()
        let first = find("Morning team")
        let second = find("All set for the demo")
        belowHeader(first)
        XCTAssertLessThan(first.frame.minY - app.navigationBars.firstMatch.frame.maxY, 110)
        XCTAssertGreaterThan(second.frame.minY, first.frame.maxY)
        capture("short-chat")
        let input = find("Message", type: .textView)
        input.tap()
        guard let opening = waitForKeyboard(visible: true) else { return }
        _ = try keyboardGap(input, opening)
        input.typeText("Sent from the simulator")
        guard let keyboard = waitForKeyboard(visible: true) else { return }
        let gap = try keyboardGap(input, keyboard)
        record("Keyboard gap \(gap), input \(input.frame), keyboard \(keyboard)")
        XCTAssertTrue((-2...20).contains(gap))
        belowHeader(first)
        capture("chat-typing")
        let send = find("Send message")
        visible(send)
        XCTAssertLessThanOrEqual(send.frame.maxY, input.frame.maxY + gap + 2)
        send.tap()
        let sent = find("Sent from the simulator", type: .staticText)
        visible(sent)
        XCTAssertGreaterThan(sent.frame.minY, second.frame.maxY)
        XCTAssertLessThan(sent.frame.maxY, input.frame.minY)
        capture("chat-sent")
        waitForKeyboard(visible: true)
        find("Conversation options").tap()
        let search = find("Search this conversation")
        belowHeader(search)
        waitForKeyboard(visible: false)
        visible(find("Mute"))
        visible(find("Profile"))
        capture("chat-options")
        search.tap()
        search.typeText("Morning\n")
        visible(find("Back to latest messages"))
        visible(find("Morning team"))
        find("Back to latest messages").tap()
        visible(find("Sent from the simulator"))
        find("Conversation options").tap()
        belowHeader(find("Search this conversation"))
        find("Conversation options").tap()
        visible(input)
        XCTAssertGreaterThan(input.frame.maxY, app.frame.height - 90)
    }

    func testSendingWhileChangingScreens() throws {
        tab("People")
        find("All set for the demo").tap()
        let input = find("Message", type: .textView)
        input.tap()
        input.typeText("Slow send")
        XCTAssertEqual(input.value as? String, "Slow send")
        find("Send message").tap()
        input.typeText("Next draft")
        XCTAssertEqual(input.value as? String, "Next draft")
        app.navigationBars.firstMatch.buttons.firstMatch.tap()
        find("All set for the demo").tap()
        visible(input)
        XCTAssertEqual(input.value as? String, "Next draft")
        let response = try fixture("confirm")
        XCTAssertEqual(response["released"], 1)
        visible(find("Slow send", type: .staticText))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label == 'Retry'")).firstMatch.waitForNonExistence(timeout: 4))
        XCTAssertEqual(input.value as? String, "Next draft")
        find("Send message").tap()
        visible(find("Next draft", type: .staticText))
        XCTAssertEqual(try fixture("counts").filter { $0.key.hasPrefix("POST ") && $0.key.hasSuffix("/messages/") }.values.reduce(0,+), 2)
    }

    func testMultilineMessageWithHistory() throws {
        tab("People")
        find("Release room").tap()
        let latest = find("Progress report 45")
        visible(latest)
        let input = find("Message", type: .textView)
        let singleLine = input.frame.height
        input.tap()
        guard let opening = waitForKeyboard(visible: true) else { return }
        _ = try keyboardGap(input, opening)
        input.typeText("Ready for review\nI checked the layout\nand the keyboard.")
        guard let keyboard = waitForKeyboard(visible: true) else { return }
        let gap = try keyboardGap(input, keyboard)
        record("Multiline keyboard gap \(gap), input \(input.frame), keyboard \(keyboard)")
        capture("long-chat")
        XCTAssertGreaterThan(input.frame.height, singleLine)
        XCTAssertTrue((-2...20).contains(gap))
        visible(latest)
        XCTAssertLessThanOrEqual(latest.frame.maxY, input.frame.minY)
        find("Send message").tap()
        let sent = find("Ready for review", type: .staticText)
        visible(sent)
        waitForKeyboard(visible: true)
        XCTAssertLessThanOrEqual(sent.frame.maxY, input.frame.minY)
        XCTAssertGreaterThanOrEqual(sent.frame.minY, app.navigationBars.firstMatch.frame.maxY)
        find("Conversation options").tap()
        waitForKeyboard(visible: false)
        belowHeader(find("Search this conversation"))
        visible(sent)
    }

    func testReadingEarlierHistory() throws {
        tab("People")
        find("Release room").tap()
        visible(find("Progress report 45"))
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75))
        top.press(forDuration: 0.1, thenDragTo: bottom)
        _ = try fixture("publish?group")
        let jump = find("unread")
        visible(jump)
        XCTAssertNil(try fixture("counts")["read:66"])
        jump.tap()
        visible(find("New group message"))
        XCTAssertTrue(jump.waitForNonExistence(timeout: 5))
        XCTAssertEqual(try fixture("counts")["read:66"], 1)
    }

    func testDemoWhenPlaneUnavailable() throws {
        visible(find("Try again", type: .button))
        let failed = try fixture("counts")
        find("Try a demo", type: .button).tap()
        visible(find("Demo · sample data"))
        tab("Projects")
        find("Atlas Mobile").tap()
        visible(find("Mobile review"))
        XCTAssertEqual(failed, try fixture("counts"))
        _ = try fixture("reset")
        let exit = find("Exit demo", type: .button)
        exit.tap()
        XCTAssertTrue(exit.waitForNonExistence(timeout: 8))
        XCTAssertTrue(app.tabBars.firstMatch.waitForExistence(timeout: 20))
        tab("Projects")
        visible(find("Server Updates"))
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Atlas Mobile'")).firstMatch.exists)
    }

    func testDemoSignedOut() throws {
        visible(find("Sign in to Plane"))
        visible(find("Try a demo"))
        XCTAssertFalse(app.tabBars.firstMatch.exists)
        let signedOut = try fixture("counts")
        find("Try a demo", type: .button).tap()
        guard app.tabBars.firstMatch.waitForExistence(timeout: 20) else {
            capture("missing-demo-tabs")
            XCTFail("Demo tabs never appeared. \(app.debugDescription)")
            return
        }
        visible(find("Demo · sample data"))
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Server Updates'")).firstMatch.exists)
        tab("Your work")
        visible(find("1 check remaining"))
        capture("demo-work")
        tab("Projects")
        find("Atlas Mobile").tap()
        belowHeader(find("Find a module"))
        visible(find("Mobile review"))
        capture("demo-project")
        app.navigationBars.firstMatch.buttons.firstMatch.tap()
        tab("People")
        find("Atlas Mobile team").tap()
        visible(find("The latest build is ready for review."))
        let input = find("Message", type: .textView)
        input.tap()
        guard let opening = waitForKeyboard(visible: true) else { return }
        _ = try keyboardGap(input, opening)
        input.typeText("Sent from the local demo")
        guard let keyboard = waitForKeyboard(visible: true) else { return }
        let gap = try keyboardGap(input, keyboard)
        let send = find("Send message")
        visible(send)
        record("Demo keyboard gap \(gap), input \(input.frame), send \(send.frame)")
        XCTAssertLessThanOrEqual(send.frame.maxY, input.frame.maxY + gap + 2)
        capture("demo-keyboard")
        send.tap()
        visible(find("Sent from the local demo", type: .staticText))
        capture("demo-chat")
        XCTAssertEqual(signedOut, try fixture("counts"), "Demo mode caused network traffic")
        find("Exit demo", type: .button).tap()
        visible(find("Sign in to Plane"))
        visible(find("Try a demo"))
        XCTAssertTrue(app.tabBars.firstMatch.waitForNonExistence(timeout: 8), app.debugDescription)
        capture("demo-exit")
    }
}
