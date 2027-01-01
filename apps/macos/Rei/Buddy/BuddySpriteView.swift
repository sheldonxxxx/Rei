import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Expressive cut-paper desktop pet rendered without a circular disc, paired with an optional transient peek bubble.
struct BuddySpriteView: View {
  @Bindable var controller: BuddyController
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var dragStartScreen: CGPoint?
  @State private var dragStartOrigin: CGPoint?
  @State private var didDrag = false

  private var agent: Agent? { controller.activeAgent }
  private var agentName: String { agent?.name ?? "Assistant" }
  private var avatarValue: String { (agent?.avatar ?? "").trimmingCharacters(in: .whitespaces) }

  var body: some View {
    let state = controller.stateOutput
    let interval: TimeInterval = {
      switch state.mood {
      case .working, .thinking, .happy, .needsYou, .attentive: 1.0 / 30.0
      case .idle, .error: 0.25
      case .sleeping: 0.8
      }
    }()

    VStack(alignment: controller.spriteAtLeading ? .leading : .trailing, spacing: 6) {
      if !controller.spriteAtTop { bubble }

      ZStack {
        // Ochre halo when approvals or takeovers need attention.
        if state.mood == .needsYou {
          Circle()
            .strokeBorder(Ink.attention.opacity(0.85), lineWidth: 2.5)
            .frame(width: 66, height: 66)
        } else if controller.isDraggingOver {
          Circle()
            .strokeBorder(Ink.accent, style: StrokeStyle(lineWidth: 2.5, dash: [5, 4]))
            .frame(width: 68, height: 68)
        }

        TimelineView(.animation(minimumInterval: interval, paused: reduceMotion)) { context in
          let t = reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate
          characterLayer(state: state, time: t)
        }
        .frame(width: 76, height: 76)

        if state.prop != .none {
          toolPropBadge(state.prop)
            .offset(x: -24, y: 18)
        }

        if state.badgeCount > 0 {
          Text("\(state.badgeCount)")
            .font(.caption2.bold())
            .foregroundStyle(Ink.canvas)
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 18)
            .background(Ink.attention, in: Capsule())
            .overlay { Capsule().strokeBorder(Ink.card, lineWidth: 1.5) }
            .offset(x: 24, y: -22)
        } else if state.mood == .error {
          Circle()
            .fill(Ink.error)
            .frame(width: 11, height: 11)
            .overlay { Circle().strokeBorder(Ink.card, lineWidth: 1.5) }
            .offset(x: 22, y: -20)
        } else if controller.hasUnreadInActiveAgent {
          Circle()
            .fill(Ink.accent)
            .frame(width: 11, height: 11)
            .overlay { Circle().strokeBorder(Ink.card, lineWidth: 1.5) }
            .offset(x: 22, y: -20)
        }
      }
      .frame(width: 78, height: 78)
      .contentShape(Circle())
      .shadow(color: .black.opacity(0.22), radius: 7, y: 3)
      .gesture(dragOrClickGesture)
      .onDrop(of: [.fileURL, .image, .url, .plainText], isTargeted: $controller.isDraggingOver) { providers in
        controller.handleDrop(providers: providers)
      }
      .contextMenu { contextMenuItems }
      .help("\(agentName) · \(state.statusLabel)")
      .accessibilityElement(children: .ignore)
      .accessibilityLabel("\(agentName), \(state.statusLabel)")
      .accessibilityHint("Click to open quick chat")
      .accessibilityAddTraits(.isButton)
      .accessibilityAction { controller.toggleCard() }

      if controller.spriteAtTop { bubble }
    }
    .padding(.top, 4)
    .padding(controller.spriteAtLeading ? .leading : .trailing, 4)
    .foregroundStyle(Ink.primary)
    .tint(Ink.accent)
    .frame(
      maxWidth: .infinity, maxHeight: .infinity,
      alignment: Alignment(
        horizontal: controller.spriteAtLeading ? .leading : .trailing,
        vertical: controller.spriteAtTop ? .top : .bottom)
    )
    .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: controller.isDraggingOver)
    .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: controller.peekText)
  }

  @ViewBuilder private var bubble: some View {
    let transition = AnyTransition.opacity.combined(with: .move(edge: controller.spriteAtTop ? .top : .bottom))
    if controller.isDraggingOver {
      dropHintPill.transition(transition)
    } else if !controller.isCardOpen, let peek = controller.peekText, !peek.isEmpty {
      peekBubble(peek).transition(transition)
    }
  }

  private var dropHintPill: some View {
    Text("Drop to ask \(agentName)")
      .font(.caption.weight(.semibold))
      .foregroundStyle(Ink.primary)
      .padding(.horizontal, 10)
      .padding(.vertical, 5)
      .background(Ink.card, in: Capsule())
      .overlay { Capsule().strokeBorder(Ink.accent, lineWidth: 1.5) }
      .shadow(color: .black.opacity(0.14), radius: 6, y: 2)
  }

  private func peekBubble(_ text: String) -> some View {
    Button {
      controller.openCard()
    } label: {
      VStack(alignment: .leading, spacing: 2) {
        Text(agentName).font(.caption2.weight(.semibold)).foregroundStyle(Ink.support)
        Text(text).font(.callout).foregroundStyle(Ink.primary).lineLimit(2).multilineTextAlignment(.leading)
      }
      .padding(.horizontal, 11)
      .padding(.vertical, 7)
      .frame(maxWidth: 236, alignment: .leading)
      .background(Ink.card, in: RoundedRectangle(cornerRadius: 14))
      .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Ink.divider) }
      .shadow(color: .black.opacity(0.15), radius: 8, y: 3)
    }
    .buttonStyle(.plain)
  }

  private func toolPropBadge(_ prop: BuddyToolProp) -> some View {
    let symbol: String = switch prop {
    case .reading: "doc.text"
    case .coding: "terminal"
    case .browsing: "safari"
    case .writing: "paintbrush.pointed"
    case .none: "circle"
    }
    return Image(systemName: symbol)
      .font(.system(size: 10, weight: .semibold))
      .foregroundStyle(Ink.primary)
      .frame(width: 22, height: 22)
      .background(Ink.card, in: Circle())
      .overlay { Circle().strokeBorder(Ink.divider, lineWidth: 1) }
      .shadow(color: .black.opacity(0.12), radius: 3, y: 1)
  }

  @ViewBuilder
  private func characterLayer(state: BuddyStateOutput, time: TimeInterval) -> some View {
    let isCustomPicture = avatarValue.hasPrefix("data:") && AgentAvatar.picture(avatarValue) != nil
    let isEmojiOrText =
      !avatarValue.isEmpty && !avatarValue.hasPrefix("bot:") && !avatarValue.hasPrefix("data:")

    let motion = motionParameters(mood: state.mood, time: time, reduceMotion: reduceMotion)

    ZStack {
      if isCustomPicture || isEmojiOrText {
        customMedallion(mood: state.mood)
          .frame(width: 54, height: 54)
          .scaleEffect(x: motion.scaleX, y: motion.scaleY)
          .rotationEffect(.degrees(motion.bodyRotationDeg))
          .offset(y: motion.offsetY)
      } else {
        let botID = AgentBot.of(avatarValue.hasPrefix("bot:") ? avatarValue : "").id
        CutPaperRigCanvas(
          botID: botID,
          mood: state.mood,
          time: time,
          gaze: controller.cursorOffset,
          reduceMotion: reduceMotion
        )
        .scaleEffect(x: motion.scaleX, y: motion.scaleY)
        .rotationEffect(.degrees(motion.bodyRotationDeg))
        .offset(y: motion.offsetY)
      }

      if state.mood == .sleeping {
        sleepZs(time: time)
          .offset(x: 20, y: -22)
      } else if state.mood == .thinking {
        thinkingDots(time: time)
          .offset(x: 20, y: -22)
      }
    }
  }

  private func customMedallion(mood: BuddyMood) -> some View {
    ZStack {
      Circle()
        .fill(Ink.card)
        .overlay { Circle().strokeBorder(mood == .needsYou ? Ink.attention : Ink.divider, lineWidth: 2) }
      AgentAvatar(value: avatarValue, size: 48)
    }
    .opacity(mood == .sleeping ? 0.8 : 1)
  }

  private func sleepZs(time: TimeInterval) -> some View {
    let drift = reduceMotion ? 0 : sin(time * 1.4) * 3
    return Text("z")
      .font(.system(size: 11, weight: .semibold, design: .rounded))
      .foregroundStyle(Ink.support)
      .offset(y: drift - 2)
      .opacity(reduceMotion ? 0.75 : 0.45 + 0.45 * abs(sin(time * 0.9)))
  }

  private func thinkingDots(time: TimeInterval) -> some View {
    HStack(spacing: 2.5) {
      ForEach(0..<3, id: \.self) { i in
        let phase = reduceMotion ? 0.7 : 0.35 + 0.65 * max(0, sin(time * 4.2 - Double(i) * 0.9))
        Circle()
          .fill(Ink.support)
          .frame(width: 4, height: 4)
          .opacity(phase)
      }
    }
    .padding(.horizontal, 5)
    .padding(.vertical, 3)
    .background(Ink.card, in: Capsule())
    .overlay { Capsule().strokeBorder(Ink.divider, lineWidth: 1) }
  }

  private struct BodyMotion {
    var scaleX: CGFloat = 1
    var scaleY: CGFloat = 1
    var bodyRotationDeg: Double = 0
    var offsetY: CGFloat = 0
  }

  private func motionParameters(mood: BuddyMood, time: TimeInterval, reduceMotion: Bool) -> BodyMotion {
    if reduceMotion {
      switch mood {
      case .sleeping: return BodyMotion(scaleX: 0.97, scaleY: 0.94, offsetY: 4)
      case .thinking: return BodyMotion(bodyRotationDeg: -5)
      case .error: return BodyMotion(bodyRotationDeg: 4, offsetY: 2)
      default: return BodyMotion()
      }
    }
    switch mood {
    case .idle:
      let breathe = CGFloat(sin(time * 1.8) * 0.015)
      return BodyMotion(scaleX: 1 - breathe * 0.4, scaleY: 1 + breathe)
    case .sleeping:
      let breathe = CGFloat(sin(time * 1.0) * 0.018)
      return BodyMotion(scaleX: 1 + breathe * 0.5, scaleY: 0.94 - breathe, offsetY: 4)
    case .attentive:
      return BodyMotion(scaleX: 1.03, scaleY: 1.03, bodyRotationDeg: sin(time * 2.4) * 1.2, offsetY: -1.5)
    case .thinking:
      return BodyMotion(bodyRotationDeg: -6 + sin(time * 1.5) * 1.5, offsetY: CGFloat(sin(time * 2.0) * 1.2))
    case .working:
      // 0.9s gentle bob matching web's bot-bob cadence.
      let bob = CGFloat(sin(time * (2 * .pi / 0.9)) * 2.4)
      return BodyMotion(scaleX: 1.01, scaleY: 1.01, offsetY: bob)
    case .needsYou:
      let cycle = time.truncatingRemainder(dividingBy: 1.8)
      let hop = cycle < 0.4 ? -abs(sin(cycle / 0.4 * .pi)) * 5.5 : 0
      return BodyMotion(scaleX: 1.03, scaleY: 1.03, bodyRotationDeg: sin(time * 5.0) * 2.0, offsetY: CGFloat(hop))
    case .happy:
      let bounce = abs(sin(time * 7.0)) * 5.0
      return BodyMotion(scaleX: 1.03, scaleY: 1.03, offsetY: CGFloat(-bounce))
    case .error:
      return BodyMotion(bodyRotationDeg: 5, offsetY: 2)
    }
  }

  private var dragOrClickGesture: some Gesture {
    DragGesture(minimumDistance: 0)
      .onChanged { _ in
        let screenPoint = NSEvent.mouseLocation
        if dragStartScreen == nil {
          dragStartScreen = screenPoint
          dragStartOrigin = controller.spriteOrigin
          didDrag = false
        }
        guard let start = dragStartScreen, let origin = dragStartOrigin else { return }
        let dx = screenPoint.x - start.x
        let dy = screenPoint.y - start.y
        if hypot(dx, dy) > 4 {
          didDrag = true
          controller.dragSprite(to: CGPoint(x: origin.x + dx, y: origin.y + dy))
        }
      }
      .onEnded { _ in
        let wasDrag = didDrag
        dragStartScreen = nil
        dragStartOrigin = nil
        didDrag = false
        if wasDrag {
          controller.finishSpriteDrag()
        } else {
          controller.toggleCard()
        }
      }
  }

  @ViewBuilder
  private var contextMenuItems: some View {
    Button(controller.isCardOpen ? "Close Quick Chat" : "Open Quick Chat") {
      controller.toggleCard()
    }
    if let agents = controller.workspace?.agents, agents.count > 1 {
      Menu("Switch Agent") {
        ForEach(agents) { item in
          Button {
            controller.selectAgent(item.id)
          } label: {
            if controller.activeAgent?.id == item.id {
              Label(item.name, systemImage: "checkmark")
            } else {
              Text(item.name)
            }
          }
        }
      }
    }
    Button("Open Rei Window") {
      AppModel.shared.showMainWindow()
    }
    Divider()
    Menu("Perch Mode") {
      ForEach(BuddyPerchMode.allCases) { mode in
        Button {
          controller.setPerchMode(mode)
        } label: {
          if controller.preferences.perchMode == mode {
            Label(mode.title, systemImage: "checkmark")
          } else {
            Text(mode.title)
          }
        }
      }
    }
    Button(controller.preferences.snoozed ? "Wake Buddy" : "Snooze Buddy") {
      controller.preferences.snoozed.toggle()
    }
    Divider()
    Button("Buddy Settings…") {
      AppModel.shared.openBuddySettings()
    }
    Button("Hide Buddy") {
      controller.setEnabled(false)
    }
  }
}

/// Layered vector renderer for the six built-in cut-paper bots using `BuddyPose` metadata.
private struct CutPaperRigCanvas: View {
  let botID: String
  let mood: BuddyMood
  let time: TimeInterval
  let gaze: CGPoint
  let reduceMotion: Bool

  var body: some View {
    let tint = BotPalette.tints[botID] ?? BotPalette.tints["sprout"]!
    let main = Color(.sRGB, red: tint.0, green: tint.1, blue: tint.2, opacity: 1)
    let shade = BotPalette.mix(tint, weight: 0.58)
    let edge = BotPalette.mix(tint, weight: 0.38)
    let fold = BotPalette.mix(tint, weight: 0.55)
    let shapes = BotArt.shapes[botID] ?? BotArt.shapes["sprout"] ?? []
    let rig = BuddyPose.rig(for: botID)

    Canvas { context, size in
      let side = min(size.width, size.height) * 0.86
      let scale = side / 64
      context.translateBy(x: (size.width - side) / 2, y: (size.height - side) / 2)
      context.scaleBy(x: scale, y: scale)

      // Lantern (`antenna`) subtle warm glow while working.
      if botID == "antenna" && mood == .working {
        let glowAlpha = reduceMotion ? 0.22 : 0.16 + 0.12 * sin(time * 4.0)
        let glowRect = CGRect(x: 9, y: 16, width: 46, height: 37)
        context.fill(Path(ellipseIn: glowRect), with: .color(main.opacity(glowAlpha)))
      }

      let blinkPhase = time.truncatingRemainder(dividingBy: 5.4)
      let isBlinking = !reduceMotion && mood == .idle && blinkPhase > 5.2

      for (index, shape) in shapes.enumerated() {
        let part: BotPart = index < rig.parts.count ? rig.parts[index] : .body
        var layerContext = context

        if part == .accent {
          let angleDeg = accentAngle(botID: botID, mood: mood, time: time, reduceMotion: reduceMotion)
          if abs(angleDeg) > 0.01 {
            layerContext.translateBy(x: rig.accentPivot.x, y: rig.accentPivot.y)
            layerContext.rotate(by: .degrees(angleDeg))
            layerContext.translateBy(x: -rig.accentPivot.x, y: -rig.accentPivot.y)
          }
        }

        if part == .eyes {
          drawExpressiveEye(
            context: &layerContext,
            shape: shape,
            mood: mood,
            isBlinking: isBlinking,
            time: time,
            gaze: gaze,
            reduceMotion: reduceMotion
          )
          continue
        }

        let path = shape.makePath()
        if let fill = shape.fill {
          let color: Color = switch fill {
          case .main: main
          case .shade: shade
          case .paper: BotPalette.paper
          case .eye: BotPalette.ink
          }
          layerContext.fill(path, with: .color(color))
          if shape.edge {
            layerContext.stroke(path, with: .color(edge), style: StrokeStyle(lineWidth: 1.5, lineJoin: .round))
          }
        } else if let line = shape.line {
          let (color, width): (Color, CGFloat) = switch line {
          case .ink: (BotPalette.ink, 1.8)
          case .strong: (BotPalette.ink, 3.0)
          case .light: (BotPalette.paper, 1.8)
          case .fold: (fold, 1.8)
          }
          layerContext.stroke(
            path,
            with: .color(color),
            style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
          )
        }
      }
    }
  }

  private func accentAngle(botID: String, mood: BuddyMood, time: TimeInterval, reduceMotion: Bool) -> Double {
    if reduceMotion { return 0 }
    let speed: Double = switch mood {
    case .working: 6.0
    case .happy: 9.0
    case .needsYou: 8.0
    case .thinking: 2.2
    case .sleeping: 0.7
    default: 1.6
    }
    let amp: Double = switch botID {
    case "cat": mood == .happy ? 14 : 6
    case "ghost": mood == .working ? 10 : 3
    case "sprout": mood == .thinking || mood == .working ? 5 : 2
    case "astro": mood == .needsYou ? 7 : 2.5
    default: 2
    }
    return sin(time * speed) * amp
  }

  private func drawExpressiveEye(
    context: inout GraphicsContext,
    shape: BotShape,
    mood: BuddyMood,
    isBlinking: Bool,
    time: TimeInterval,
    gaze: CGPoint,
    reduceMotion: Bool
  ) {
    guard
      let ellipseOp = shape.ops.first(where: {
        if case .ellipse = $0 { return true }
        return false
      }),
      case .ellipse(let cx, let cy, let rx, let ry) = ellipseOp
    else {
      context.fill(shape.makePath(), with: .color(BotPalette.ink))
      return
    }

    let stroke = StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round)

    if mood == .sleeping || isBlinking {
      // Closed curved arc: ◡
      var arc = Path()
      arc.move(to: CGPoint(x: cx - rx * 1.15, y: cy))
      arc.addQuadCurve(
        to: CGPoint(x: cx + rx * 1.15, y: cy),
        control: CGPoint(x: cx, y: cy + ry * 0.95)
      )
      context.stroke(arc, with: .color(BotPalette.ink), style: stroke)
      return
    }

    if mood == .happy {
      // Happy curved arc: ◠
      var arc = Path()
      arc.move(to: CGPoint(x: cx - rx * 1.2, y: cy + 0.5))
      arc.addQuadCurve(
        to: CGPoint(x: cx + rx * 1.2, y: cy + 0.5),
        control: CGPoint(x: cx, y: cy - ry * 1.05)
      )
      context.stroke(arc, with: .color(BotPalette.ink), style: stroke)
      return
    }

    // Gaze offset from thinking or nearby cursor.
    var gx: CGFloat = 0
    var gy: CGFloat = 0
    if mood == .thinking {
      gx = reduceMotion ? 1.1 : CGFloat(sin(time * 2.1) * 1.5)
      gy = -1.1
    } else if mood == .working && !reduceMotion {
      gx = CGFloat(sin(time * 2.6) * 1.2)
    } else {
      gx = min(max(gaze.x * 1.3, -1.4), 1.4)
      gy = min(max(gaze.y * 1.1, -1.2), 1.2)
    }

    let scale: CGFloat = mood == .needsYou ? 1.2 : 1.0
    let erx = rx * scale
    let ery = ry * scale
    let rect = CGRect(x: cx + gx - erx, y: cy + gy - ery, width: erx * 2, height: ery * 2)
    context.fill(Path(ellipseIn: rect), with: .color(BotPalette.ink))

    if mood == .needsYou {
      let glint = CGRect(x: cx + gx - 0.5, y: cy + gy - ery * 0.65, width: 1.3, height: 1.3)
      context.fill(Path(ellipseIn: glint), with: .color(BotPalette.paper))
    }
  }
}
