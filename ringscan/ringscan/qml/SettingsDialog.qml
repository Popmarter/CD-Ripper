import QtQuick
import QtQuick.Controls
import QtQuick.Layouts
import QtQuick.Dialogs

Dialog {
    id: dlg
    title: "Instellingen"
    modal: true
    width: 640
    standardButtons: Dialog.Ok | Dialog.Cancel
    property var s: ({})

    function openWith(m) {
        s = m
        outDir.text = m.out_dir; dpi.currentIndex = Math.max(0, m.dpis.indexOf(m.dpi))
        disc.currentIndex = Math.max(0, m.disc_dpis.indexOf(m.disc_dpi))
        naps.text = m.naps2; prof.text = m.profile; dump.text = m.dump; token.text = m.token
        open()
    }
    onAccepted: app.setSettings({ out_dir: outDir.text, dpi: dpi.currentText, disc_dpi: disc.currentText, naps2: naps.text,
                                  profile: prof.text, dump: dump.text, token: token.text })

    FolderDialog { id: pickOut; onAccepted: outDir.text = app.localPath(selectedFolder.toString()) }
    FolderDialog { id: pickDump; onAccepted: dump.text = app.localPath(selectedFolder.toString()) }
    FileDialog { id: pickExe; nameFilters: ["NAPS2.Console.exe (NAPS2.Console.exe)"]; onAccepted: naps.text = app.localPath(selectedFile.toString()) }

    GridLayout {
        anchors.fill: parent
        columns: 2
        columnSpacing: 8
        rowSpacing: 6
        Label { text: "Opslaan in (elke cd krijgt hier een eigen map)"; Layout.columnSpan: 2 }
        TextField { id: outDir; Layout.fillWidth: true }
        Button { text: "Kiezen…"; onClicked: pickOut.open() }
        Label { text: "Resolutie (dpi), 4800 leest het best"; Layout.columnSpan: 2; topPadding: 8 }
        ComboBox { id: dpi; model: dlg.s.dpis || []; Layout.columnSpan: 2 }
        Label { text: "Archiefbeeld van de hele cd na elke scan (kleur, dpi)"; Layout.columnSpan: 2; topPadding: 8 }
        ComboBox { id: disc; model: dlg.s.disc_dpis || []; Layout.columnSpan: 2 }
        Label { text: "NAPS2.Console.exe (leeg = zelf zoeken)"; Layout.columnSpan: 2; topPadding: 8 }
        TextField { id: naps; Layout.fillWidth: true }
        Button { text: "Kiezen…"; onClicked: pickExe.open() }
        Label { text: "NAPS2-profiel"; Layout.columnSpan: 2; topPadding: 8 }
        TextField { id: prof; Layout.fillWidth: true }
        Button { text: "Hoe maak ik het?"; flat: true; onClicked: help.open() }
        Label { text: dlg.s.naps2_note || ""; opacity: 0.75; font.pixelSize: 12; wrapMode: Text.Wrap; Layout.columnSpan: 2; Layout.fillWidth: true }
        Label { text: "Discogs-map (met cd_releases.jsonl en de binnenring-index)"; Layout.columnSpan: 2; topPadding: 8 }
        TextField { id: dump; Layout.fillWidth: true }
        Button { text: "Kiezen…"; onClicked: pickDump.open() }
        Label { text: "Discogs-token (voor online zoeken en je collectie)"; Layout.columnSpan: 2; topPadding: 8 }
        TextField { id: token; Layout.fillWidth: true; echoMode: TextInput.Password }
        Button { text: "Token maken"; flat: true; onClicked: app.openUrl("https://www.discogs.com/settings/developers") }
        Label {
            text: (dlg.s.account ? dlg.s.account + " " : "") + "Maak het token op Discogs bij Settings → Developers → Generate new token. Het wordt alleen op deze pc bewaard."
            opacity: 0.75; font.pixelSize: 12; wrapMode: Text.Wrap; Layout.columnSpan: 2; Layout.fillWidth: true
        }
    }

    Dialog {
        id: help
        title: "NAPS2-profiel"
        modal: true
        anchors.centerIn: parent
        width: 560
        standardButtons: Dialog.Ok
        Label { width: parent.width; wrapMode: Text.Wrap; text: dlg.s.profile_help || "" }
    }
}
