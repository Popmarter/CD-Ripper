import QtQuick
import QtQuick.Controls
import QtQuick.Layouts

ApplicationWindow {
    id: w
    width: 1000
    height: 680
    title: "Zoeken op Discogs – " + app.title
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

    property string searched: ""
    property string status: ""
    property real prog: 0
    property bool searching: false
    property var cands: []
    property int found: -1
    property int foundId: 0
    property string collText: ""
    property bool collBusy: false

    function start(values) {
        var codes = []
        for (var i = 0; i < values.length; i++) if (values[i].text.trim() !== "") codes.push(values[i].text.trim())
        searched = codes.join(" · ")
        status = "Zoeken…"; prog = 0; cands = []; found = -1; foundId = 0
        collText = app.discogsUser ? "Ingelogd als " + app.discogsUser + "." : ""
        collBusy = false; urlField.text = ""
        searching = true
        show(); raise(); requestActivate()
        app.searchDiscogs(values)
    }
    function folderIndex() {
        for (var i = 0; i < app.folders.length; i++) if (app.folders[i].id === app.folderId) return i
        for (i = 0; i < app.folders.length; i++) if (app.folders[i].id === 1) return i
        return 0
    }
    function add(rid, url) {
        if (!app.folders.length) return
        app.addToCollection(rid, url, app.folders[folderBox.currentIndex].id)
    }

    Connections {
        target: app
        function onDiscogsProgress(m, f) { if (w.searching) { w.status = m; w.prog = f } }
        function onDiscogsDone(r) {
            w.searching = false; w.status = r.status; w.prog = 1; w.cands = r.cands; w.found = r.found
            w.foundId = r.found === 1 && r.cands.length ? r.cands[0].id : 0
        }
        function onCollMsg(t, done) { w.collText = t; w.collBusy = !done }
        function onCollAsk(q, rid, fid) { ask.rid = rid; ask.fid = fid; askText.text = q; ask.open() }
    }

    ColumnLayout {
        anchors.fill: parent
        spacing: 0
        Rectangle {
            Layout.fillWidth: true
            implicitHeight: head.implicitHeight + 28
            color: cCard
            ColumnLayout {
                id: head
                anchors.fill: parent
                anchors.margins: 14
                anchors.leftMargin: 20
                anchors.rightMargin: 20
                spacing: 6
                Label { text: "Zoeken op Discogs"; font.pixelSize: 18; font.weight: Font.DemiBold }
                Label { text: "Gezocht met: " + w.searched; color: cText2; font.family: Qt.platform.os === "windows" ? "Cascadia Mono" : "DejaVu Sans Mono"; wrapMode: Text.Wrap; Layout.fillWidth: true }
                Label { text: w.status; wrapMode: Text.Wrap; Layout.fillWidth: true }
                ProgressBar { value: w.prog; Layout.fillWidth: true; visible: w.searching }
            }
            Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: 1; color: cLine }
        }

        Rectangle {
            visible: !w.searching
            Layout.fillWidth: true
            Layout.leftMargin: 20
            Layout.rightMargin: 20
            Layout.topMargin: 16
            implicitHeight: coll.implicitHeight + 28
            color: cCard; radius: 8; border.color: cLine
            ColumnLayout {
                id: coll
                anchors.fill: parent
                anchors.margins: 14
                spacing: 8
                Label { text: "Toevoegen aan je Discogs-collectie"; font.pixelSize: 15; font.weight: Font.DemiBold }
                Label {
                    visible: !app.hasToken || app.folders.length === 0
                    text: !app.hasToken ? "Vul eerst je Discogs-token in bij Instellingen."
                          : (app.foldersError ? "Je collectiemappen konden niet worden opgehaald: " + app.foldersError : "Collectiemappen ophalen…")
                    color: cText2; wrapMode: Text.Wrap; Layout.fillWidth: true
                }
                RowLayout {
                    visible: app.hasToken && app.folders.length > 0
                    spacing: 8
                    Label { text: "Map"; color: cText2; Layout.preferredWidth: 100 }
                    ComboBox {
                        id: folderBox
                        model: app.folders
                        textRole: "name"
                        currentIndex: w.folderIndex()
                        Layout.preferredWidth: 280
                    }
                    Button {
                        visible: w.foundId > 0
                        text: "Gevonden uitgave toevoegen"
                        highlighted: true
                        enabled: !w.collBusy
                        onClicked: w.add(w.foundId, "")
                    }
                }
                RowLayout {
                    visible: app.hasToken && app.folders.length > 0
                    spacing: 8
                    Label { text: "Andere versie"; color: cText2; Layout.preferredWidth: 100 }
                    TextField {
                        id: urlField
                        Layout.preferredWidth: 420
                        placeholderText: "https://www.discogs.com/release/37654011"
                        onAccepted: w.add(0, text)
                    }
                    Button {
                        text: "Deze versie toevoegen"
                        highlighted: w.foundId === 0
                        enabled: !w.collBusy && urlField.text.trim() !== ""
                        onClicked: w.add(0, urlField.text)
                    }
                }
                Label { visible: app.hasToken && app.folders.length > 0; text: "Plak de link van een release op Discogs."; color: cText2; font.pixelSize: 12 }
                Label { text: w.collText; visible: text !== ""; color: cText2; font.pixelSize: 12; wrapMode: Text.Wrap; Layout.fillWidth: true }
            }
        }

        ListView {
            id: list
            Layout.fillWidth: true
            Layout.fillHeight: true
            Layout.margins: 20
            Layout.topMargin: 8
            spacing: 8
            clip: true
            model: w.cands
            ScrollBar.vertical: ScrollBar { policy: list.contentHeight > list.height ? ScrollBar.AsNeeded : ScrollBar.AlwaysOff }
            delegate: Rectangle {
                width: list.width
                height: card.implicitHeight + 24
                color: cCard; radius: 8
                border.color: w.found > 0 ? cOk : cLine
                ColumnLayout {
                    id: card
                    anchors.fill: parent
                    anchors.margins: 12
                    anchors.leftMargin: 16
                    spacing: 4
                    RowLayout {
                        Label { text: (index + 1) + ""; color: cText2; font.weight: Font.DemiBold; Layout.preferredWidth: 20 }
                        Label { text: modelData.title; font.pixelSize: 15; font.weight: Font.DemiBold; wrapMode: Text.Wrap; Layout.fillWidth: true }
                        Label { text: modelData.pct + "%"; color: cOk; font.weight: Font.DemiBold }
                    }
                    Label {
                        text: modelData.url; color: cBrand; font.underline: true; leftPadding: 26
                        MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: app.openUrl(modelData.url) }
                    }
                    Repeater {
                        model: modelData.rows
                        RowLayout {
                            spacing: 8
                            Label { text: modelData.mark; Layout.preferredWidth: 18; leftPadding: 26; font.weight: Font.Bold
                                    color: modelData.tone === "ok" ? cOk : modelData.tone === "bad" ? cBad : modelData.tone === "warn" ? cWarn : cText2 }
                            Label { text: modelData.code; font.family: Qt.platform.os === "windows" ? "Cascadia Mono" : "DejaVu Sans Mono"; Layout.preferredWidth: 240; leftPadding: 18 }
                            Label { text: modelData.note; color: modelData.tone === "bad" ? cBad : cText2; font.pixelSize: 12; wrapMode: Text.Wrap; Layout.fillWidth: true }
                        }
                    }
                }
            }
        }
    }

    Dialog {
        id: ask
        property int rid: 0
        property int fid: 0
        title: "Staat al in je collectie"
        modal: true
        anchors.centerIn: parent
        width: 460
        standardButtons: Dialog.Yes | Dialog.No
        Label { id: askText; width: parent.width; wrapMode: Text.Wrap }
        onAccepted: app.confirmAdd(rid, fid)
        onRejected: { w.collText = "Niet toegevoegd: staat al in je collectie."; w.collBusy = false }
    }
}
