import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Dialogs

ApplicationWindow {
    id: win
    width: 1280
    height: 820
    minimumWidth: 1060
    minimumHeight: 700
    visible: true
    title: "CD-Matrix Scanner " + app.version
    color: cBg

    // Kleuren volgen het licht/donker-thema van Windows (net als de knoppen van de Fluent-stijl).
    readonly property bool dark: Application.styleHints.colorScheme !== Qt.Light
    readonly property color cBg: dark ? "#202020" : "#FAFAFA"
    readonly property color cCard: dark ? "#2B2B2B" : "#FFFFFF"
    readonly property color cText: dark ? "#FFFFFF" : "#242424"
    readonly property color cText2: dark ? "#C5C5C5" : cText2
    readonly property color cLine: dark ? "#3A3A3A" : "#E0E0E0"
    readonly property color cBrand: dark ? "#479EF5" : cBrand
    readonly property color cOk: dark ? "#54B054" : "#0E700E"
    readonly property color cOkBg: dark ? "#052505" : "#F1FAF1"
    readonly property color cOkLine: dark ? cOk : "#9FD89F"
    readonly property color cBad: dark ? "#DC626D" : cBad
    readonly property color cWarn: dark ? "#F2C661" : cWarn
    readonly property string mono: Qt.platform.os === "windows" ? "Cascadia Mono" : "DejaVu Sans Mono"

    property bool dirty: false
    property bool loadingValues: false
    property int curScan: -1
    property var pending: null                 // actie die wacht op "opslaan?"
    property bool closingForReal: false

    function curUrl() {
        for (var i = 0; i < app.strips.length; i++)
            if (app.strips[i].num === curScan) return app.strips[i].url
        return app.strips.length ? app.strips[app.strips.length - 1].url : ""
    }

    // ---- codes
    function collect() {
        var out = []
        for (var i = 0; i < kindRep.count; i++) {
            var it = kindRep.itemAt(i)
            for (var j = 0; j < it.vals.count; j++)
                out.push({ kind: it.kind, text: it.vals.get(j).text })
        }
        return out
    }
    function loadValues(values) {
        loadingValues = true
        for (var i = 0; i < kindRep.count; i++) {
            var it = kindRep.itemAt(i)
            it.vals.clear()
            for (var j = 0; j < values.length; j++)
                if (values[j].kind === it.kind && it.vals.count < 4) it.vals.append({ text: values[j].text })
            if (it.vals.count === 0) it.vals.append({ text: "" })
        }
        loadingValues = false
        dirty = false
    }
    function save() {
        if (!app.hasSession) return false
        loadValues(app.save(collect()))
        return true
    }
    function guard(action) {                  // eerst vragen of er opgeslagen moet worden
        if (!dirty) { action(); return }
        pending = action
        saveAsk.open()
    }

    Connections {
        target: app
        function onValuesLoaded(values) { loadValues(values); curScan = -1 }
        function onMessage(title, text) { msg.title = title; msg.text = text; msg.open() }
        function onScanned(num) { curScan = num; ring.off = 0 }
        function onStripsChanged() { if (curScan === -1 && app.strips.length) curScan = app.strips[app.strips.length - 1].num }
    }

    onClosing: (close) => {
        if (closingForReal) return
        if (dirty) {
            close.accepted = false
            pending = function () { closingForReal = true; app.closeSession(); win.close() }
            saveAsk.open()
        } else {
            app.closeSession()
        }
    }

    // ================================================================ knoppenbalk
    header: ToolBar {
        RowLayout {
            anchors.fill: parent
            anchors.leftMargin: 8
            anchors.rightMargin: 8
            spacing: 2
            ToolButton { text: "Nieuwe cd"; enabled: !app.busy; onClicked: guard(function () { newDlg.open() }) }
            ToolButton {
                id: openBtn
                text: "Cd openen ▾"
                enabled: !app.busy
                onClicked: { recentModel.clear(); var r = app.recent(); for (var i = 0; i < r.length; i++) recentModel.append(r[i]); openMenu.popup(openBtn, 0, openBtn.height) }
                ListModel { id: recentModel }
                Menu {
                    id: openMenu
                    Repeater {
                        model: recentModel
                        MenuItem { text: name + "   ·   " + when; onTriggered: guard(function () { app.openSession(path) }) }
                    }
                    MenuSeparator { visible: recentModel.count > 0 }
                    MenuItem { text: "Andere map kiezen…"; onTriggered: guard(function () { folderDlg.open() }) }
                }
            }
            ToolSeparator {}
            ToolButton {
                text: app.strips.length ? "Opnieuw scannen" : "Scannen"
                enabled: app.hasSession && !app.busy
                onClicked: scanAsk.open()
            }
            ToolButton { text: "Map openen"; enabled: app.hasSession; onClicked: app.openFolder() }
            Item { Layout.fillWidth: true }
            Label { text: "CD-Matrix Scanner " + app.version; color: cText2; font.pixelSize: 12; rightPadding: 12 }
            ToolButton { text: "Instellingen"; onClicked: settings.openWith(app.settings()) }
        }
    }

    // ================================================================ onderbalk
    footer: ToolBar {
        RowLayout {
            anchors.fill: parent
            anchors.leftMargin: 24
            anchors.rightMargin: 24
            spacing: 8
            Label { text: dirty ? "Nog niet opgeslagen" : app.status; color: cText2; font.pixelSize: 12; elide: Text.ElideRight; Layout.maximumWidth: 640 }
            ProgressBar {
                visible: app.busy
                indeterminate: app.progress < 0
                value: Math.max(0, app.progress)
                Layout.preferredWidth: 200
            }
            Item { Layout.fillWidth: true }
            Button { text: "Opslaan"; enabled: app.hasSession; onClicked: save() }
            Button {
                text: "Zoeken op Discogs"
                enabled: app.hasSession
                onClicked: { if (dirty) save(); discogs.start(collect()) }
            }
            Button {
                text: "Opslaan en afsluiten"
                highlighted: true
                enabled: app.hasSession && !app.busy
                onClicked: { if (save()) { app.closeSession() } }
            }
        }
    }

    // ================================================================ inhoud
    ColumnLayout {
        anchors.fill: parent
        anchors.leftMargin: 24
        anchors.rightMargin: 24
        anchors.topMargin: 14
        anchors.bottomMargin: 14
        spacing: 12

        RowLayout {
            spacing: 12
            Label { text: app.title; font.pixelSize: 22; font.weight: Font.DemiBold; color: cText }
            Label { text: app.meta; color: cText2; font.pixelSize: 12; Layout.alignment: Qt.AlignBaseline }
            Rectangle {
                visible: app.hasSession
                color: cOkBg; border.color: cOkLine; radius: 10
                implicitWidth: openLbl.implicitWidth + 16; implicitHeight: openLbl.implicitHeight + 4
                Label { id: openLbl; anchors.centerIn: parent; text: "open"; color: cOk; font.pixelSize: 12 }
            }
            Label {
                visible: app.discogsUrl !== ""
                text: "In je collectie: release " + app.discogsUrl.replace(/.*\//, "") + " ↗"
                color: cBrand; font.pixelSize: 12; font.underline: true
                MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: app.openUrl(app.discogsUrl) }
            }
            Item { Layout.fillWidth: true }
        }

        // ---- binnenring
        Rectangle {
            Layout.fillWidth: true
            Layout.fillHeight: true
            color: cCard; radius: 8; border.color: cLine
            ColumnLayout {
                anchors.fill: parent
                anchors.margins: 16
                spacing: 10
                RowLayout {
                    spacing: 6
                    Label { text: "Binnenring"; font.pixelSize: 16; font.weight: Font.DemiBold; color: cText }
                    Label { text: "Sleep of scroll om de ring rond te draaien"; color: cText2; font.pixelSize: 12; leftPadding: 6 }
                    Repeater {
                        model: app.strips.length > 1 ? app.strips : []
                        Button {
                            text: "Scan " + modelData.num
                            highlighted: modelData.num === curScan || (curScan === -1 && index === app.strips.length - 1)
                            onClicked: curScan = modelData.num
                        }
                    }
                    Item { Layout.fillWidth: true }
                    Label { text: Math.round(ring.deg) + "°"; font.family: mono; color: cText2; Layout.preferredWidth: 44; horizontalAlignment: Text.AlignRight }
                    Button { text: "◀"; enabled: ring.tileW > 0; onClicked: ring.turn(-2); autoRepeat: true }
                    Button { text: "▶"; enabled: ring.tileW > 0; onClicked: ring.turn(2); autoRepeat: true }
                    Button { text: "Naar 12 uur"; enabled: ring.tileW > 0; onClicked: ring.goto(0) }
                    Button { text: "Contrast"; checkable: true; checked: ring.contrast; onToggled: ring.contrast = checked }
                    Button { text: "Spiegelen"; checkable: true; checked: ring.mirrored; onToggled: ring.mirrored = checked }
                    Button { text: "Op zijn kop"; checkable: true; checked: ring.upside; onToggled: ring.upside = checked }
                }
                RingBand {
                    id: ring
                    Layout.fillWidth: true
                    Layout.fillHeight: true
                    Layout.minimumHeight: 140
                    source: curUrl()
                    emptyText: app.hasSession ? "Klik op Scannen" : "Klik op nieuwe cd"
                }
                Slider {
                    id: slider
                    Layout.fillWidth: true
                    from: 0; to: 360
                    enabled: ring.tileW > 0
                    onMoved: ring.off = value / 360 * ring.tileW
                    Binding on value { value: ring.deg; when: !slider.pressed }
                }
            }
        }

        // ---- codes
        Rectangle {
            Layout.fillWidth: true
            implicitHeight: codesCol.implicitHeight + 32
            color: cCard; radius: 8; border.color: cLine
            ColumnLayout {
                id: codesCol
                anchors.fill: parent
                anchors.margins: 16
                spacing: 6
                RowLayout {
                    spacing: 12
                    Label { text: "Codes in de binnenring"; font.pixelSize: 16; font.weight: Font.DemiBold; color: cText }
                    Label { text: "Typ over wat je in de ring ziet. Per soort kun je er meer toevoegen."; color: cText2; font.pixelSize: 12 }
                }
                Repeater {
                    id: kindRep
                    model: app.kinds
                    delegate: RowLayout {
                        id: kindRow
                        property string kind: modelData.kind
                        property string hint: modelData.hint
                        property alias vals: valsModel
                        spacing: 8
                        ListModel { id: valsModel }
                        Label { text: modelData.kind; font.weight: Font.DemiBold; color: cText; Layout.preferredWidth: 190 }
                        Repeater {
                            model: valsModel
                            delegate: TextField {
                                Layout.preferredWidth: 250
                                text: model.text
                                placeholderText: kindRow.hint
                                font.family: mono
                                enabled: app.hasSession
                                onTextEdited: { valsModel.setProperty(index, "text", text); if (!loadingValues) dirty = true }
                            }
                        }
                        Button {
                            text: "+ Toevoegen"
                            flat: true
                            enabled: app.hasSession && valsModel.count < 4
                            onClicked: valsModel.append({ text: "" })
                        }
                        Item { Layout.fillWidth: true }
                    }
                }
            }
        }
    }

    // ================================================================ dialogen
    Dialog {
        id: newDlg
        title: "Nieuwe cd"
        modal: true
        anchors.centerIn: parent
        width: 520
        onOpened: { newName.text = ""; newErr.text = ""; newName.forceActiveFocus() }
        function go(scan) {
            var err = app.newCd(newName.text)
            if (err) { newErr.text = err; return }
            close()
            if (scan) app.scan()
        }
        ColumnLayout {
            anchors.fill: parent
            spacing: 10
            Label { text: "Geef de cd een naam, bijvoorbeeld artiest – titel. Hij krijgt een eigen map."; wrapMode: Text.Wrap; Layout.fillWidth: true; color: cText2 }
            TextField { id: newName; Layout.fillWidth: true; placeholderText: "Artiest – titel"; onAccepted: newDlg.go(true) }
            Label { text: app.placeHelp(); wrapMode: Text.Wrap; Layout.fillWidth: true; color: cText2; font.pixelSize: 12 }
            Label { id: newErr; visible: text !== ""; color: cBad; wrapMode: Text.Wrap; Layout.fillWidth: true }
        }
        footer: DialogButtonBox {
            Button { text: "Annuleren"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            Button { text: "Alleen maken"; onClicked: newDlg.go(false) }
            Button { text: "Maken en scannen"; highlighted: true; onClicked: newDlg.go(true) }
        }
    }

    Dialog {
        id: scanAsk
        title: app.strips.length ? "Opnieuw scannen" : "Scannen"
        modal: true
        anchors.centerIn: parent
        width: 480
        standardButtons: Dialog.Ok | Dialog.Cancel
        Label {
            width: parent.width
            wrapMode: Text.Wrap
            text: (app.strips.length ? "De vorige scan blijft bewaard in de map, de nieuwe wordt getoond.\n\n" : "") + app.placeHelp()
        }
        onAccepted: app.scan()
    }

    Dialog {
        id: saveAsk
        title: "Niet opgeslagen"
        modal: true
        anchors.centerIn: parent
        width: 440
        Label { width: parent.width; wrapMode: Text.Wrap; text: "De codes van deze cd zijn nog niet opgeslagen. Nu opslaan?" }
        footer: DialogButtonBox {
            Button { text: "Annuleren"; DialogButtonBox.buttonRole: DialogButtonBox.RejectRole }
            Button { text: "Niet opslaan"; onClicked: { saveAsk.close(); dirty = false; var a = pending; pending = null; if (a) a() } }
            Button { text: "Opslaan"; highlighted: true; onClicked: { saveAsk.close(); save(); var a = pending; pending = null; if (a) a() } }
        }
    }

    Dialog {
        id: msg
        property alias text: msgText.text
        modal: true
        anchors.centerIn: parent
        width: 520
        standardButtons: Dialog.Ok
        Label { id: msgText; width: parent.width; wrapMode: Text.Wrap }
    }

    FolderDialog {
        id: folderDlg
        title: "Welke cd (map) openen?"
        currentFolder: app.outDir()
        onAccepted: app.openSession(selectedFolder.toString())
    }

    SettingsDialog { id: settings; anchors.centerIn: parent }
    DiscogsWindow { id: discogs }
}
