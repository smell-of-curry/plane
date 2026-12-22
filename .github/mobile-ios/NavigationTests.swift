// Copyright (c) 2023-present Plane Software, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only

import XCTest

final class NavigationTests: XCTestCase {
    let app = XCUIApplication()

    override func setUpWithError() throws {
        continueAfterFailure = false
        app.launch()
        XCTAssertTrue(app.tabBars.firstMatch.waitForExistence(timeout: 30), app.debugDescription)
    }

    func capture(_ name: String) {
        let image = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        image.name = name
        image.lifetime = .keepAlways
        add(image)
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

    func testChat() throws {
        tab("People")
        find("All set for the demo").tap()
        let input = find("Message", type: .textView)
        input.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        input.typeText("Sent from the simulator")
        capture("chat-typing")
        let gap = keyboard.frame.minY - input.frame.maxY
        print("Keyboard gap \(gap), input \(input.frame), keyboard \(keyboard.frame)")
        XCTAssertTrue((-2...20).contains(gap))
    }
}
