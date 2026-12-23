import QtQuick
import QtQuick.Effects

// De uitgerolde binnenring als band die je rond draait: slepen (met naloop), scrollen, pijltjes.
// Alles wordt door de grafische kaart getekend; de strook wordt in de achtergrond geladen.
Rectangle {
    id: band
    color: "#1A1A1A"
    radius: 4
    clip: true
    focus: true
    activeFocusOnTab: true

    property url source: ""
    property bool contrast: false
    property bool mirrored: false
    property bool upside: false
    property string emptyText: ""
    property real off: 0                       // pixels vanaf 12 uur, op de getoonde hoogte
    readonly property real tileW: probe.status === Image.Ready && probe.implicitHeight > 0
                                  ? probe.implicitWidth * height / probe.implicitHeight : 0
    readonly property real frac: tileW > 0 ? ((off % tileW) + tileW) % tileW : 0
    readonly property real deg: tileW > 0 ? frac / tileW * 360 : 0
    readonly property bool loading: source != "" && probe.status !== Image.Ready

    function turn(d) {                       // vloeiend een aantal graden draaien
        if (tileW <= 0) return
        flick.stop()
        var start = smooth.running ? smooth.to : off
        smooth.stop()
        smooth.from = off
        smooth.to = start + d / 360 * tileW
        smooth.start()
    }
    function goto(d) {
        if (tileW <= 0) return
        var target = d / 360 * tileW
        var cur = frac
        var diff = target - cur
        if (diff > tileW / 2) diff -= tileW
        if (diff < -tileW / 2) diff += tileW
        turn(diff / tileW * 360)
    }

    NumberAnimation { id: smooth; target: band; property: "off"; duration: 180; easing.type: Easing.OutCubic }
    NumberAnimation { id: flick; target: band; property: "off"; easing.type: Easing.OutQuart }

    // Eén keer laden om de maat te weten (asynchroon: het scherm blijft tekenen).
    Image {
        id: probe
        visible: false
        source: band.source
        asynchronous: true
        sourceSize.height: 700
    }

    Item {
        id: strip
        anchors.fill: parent
        rotation: band.upside ? 180 : 0
        visible: !band.contrast
        Repeater {
            model: band.tileW > 0 ? Math.ceil(band.width / band.tileW) + 1 : 0
            delegate: Image {
                x: index * band.tileW - band.frac
                width: band.tileW
                height: band.height
                source: band.source
                sourceSize.height: 700
                asynchronous: true
                smooth: true
                mipmap: true
                mirror: band.mirrored
                Rectangle { x: 0; width: 2; height: parent.height; color: "#0F6CBD"; opacity: 0.9 }
            }
        }
    }
    MultiEffect {
        anchors.fill: strip
        source: strip
        visible: band.contrast
        contrast: 0.55
        brightness: 0.08
    }

    Text {
        anchors.centerIn: parent
        visible: band.source == "" || band.loading
        text: band.loading ? "Ring laden…" : band.emptyText
        color: "#BDBDBD"
        font.pixelSize: 15
    }

    DragHandler {
        id: drag
        target: null
        yAxis.enabled: false
        property real startOff: 0
        onActiveChanged: {
            if (active) {
                band.forceActiveFocus()
                smooth.stop(); flick.stop()
                startOff = band.off
            } else {
                var v = centroid.velocity.x            // pixels per seconde
                if (Math.abs(v) > 60) {
                    var dist = Math.max(-band.tileW / 6, Math.min(band.tileW / 6, -v * 0.3))
                    flick.from = band.off
                    flick.to = band.off + dist
                    flick.duration = 700
                    flick.start()
                }
            }
        }
        onActiveTranslationChanged: if (active) band.off = startOff - activeTranslation.x * (band.upside ? -1 : 1)
    }
    WheelHandler {
        acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
        onWheel: (ev) => {
            var d = ev.angleDelta.y !== 0 ? ev.angleDelta.y : ev.angleDelta.x
            band.turn(-d / 120 * 2)
        }
    }
    Keys.onLeftPressed: turn(-1)
    Keys.onRightPressed: turn(1)
}
