import SwiftUI

/// Schema-driven native control tree. Omitted optional fields stay omitted on PATCH.
struct Fields: View {
  let label: String
  let schema: Value
  @Binding var value: Value
  @Environment(Workspace.self) private var model
  @State private var variant = 0
  @State private var newKey = ""

  var body: some View {
    let choices = schema["enum"].list
    let variants = schema["anyOf"].list
    VStack(alignment: .leading, spacing: 8) {
      if label == "Zip" {
        PackageField(archive: true, value: $value)
      } else if label == "Schedule", !variants.isEmpty {
        ScheduleFields(value: $value)
      } else if !variants.isEmpty {
        Picker(label, selection: $variant) {
          ForEach(variants.indices, id: \.self) { i in
            let item = variants[i]
            Text(optionTitle(item, index: i)).tag(i)
          }
        }.onChange(of: variant) {
          if variants.indices.contains(variant) { value = variants[variant].initial }
        }
        if variants.indices.contains(variant) {
          AnyView(Fields(label: label, schema: variants[variant], value: $value)).id(variant)
        }
      } else if !choices.isEmpty {
        Picker(
          label,
          selection: Binding(
            get: { value.text },
            set: { choice in
              value = choices.first { $0.text == choice } ?? .string(choice)
            })
        ) {
          ForEach(choices.indices, id: \.self) { i in Text(choices[i].text.displayName).tag(choices[i].text) }
        }
      } else if schema.fields["const"] != nil {
        LabeledContent(label, value: schema["const"].text)
      } else {
        switch schema["type"].text {
        case "object":
          if label == "Transcript" || label == "Package" { PackageField(archive: false, value: $value) }
          ObjectFields(label: label, schema: schema, value: $value)
        case "array":
          Text(label).font(.headline)
          ForEach(value.list.indices, id: \.self) { i in
            HStack(alignment: .top) {
              AnyView(
                Fields(
                  label: "Item \(i+1)", schema: schema["items"],
                  value: Binding(
                    get: {
                      value.list.indices.contains(i) ? value.list[i] : .null
                    },
                    set: { element in
                      var a = value.list
                      if a.indices.contains(i) {
                        a[i] = element
                        value = .array(a)
                      }
                    })))
              Button("Remove", systemImage: "minus.circle") {
                var a = value.list
                if a.indices.contains(i) {
                  a.remove(at: i)
                  value = .array(a)
                }
              }.labelStyle(.iconOnly).help("Remove item")
            }
          }
          Button("Add item", systemImage: "plus") { value = .array(value.list + [schema["items"].initial]) }
        case "boolean": Toggle(label, isOn: Binding(get: { value.flag }, set: { value = .bool($0) }))
        case "number", "integer":
          Text(label).font(.headline)
          TextField(
            label, value: Binding(get: { value.numeric }, set: { value = .number($0) }),
            format: .number.grouping(.never))
        case "":
          FreeValue(label: label, value: $value)
        case "null": Text("Reset to default").foregroundStyle(Ink.attention)
        default:
          Text(label).font(.headline)
          let binding = Binding(get: { value.text }, set: { value = .string($0) })
          if [
            "Agent Id", "Session Id", "Space Id", "Page Id", "File Id", "Model", "Skill", "Connector Id", "Trigger Id",
          ].contains(label) {
            ReferencePicker(label: label, model: model, value: $value)
          } else if label.range(
            of: "password|secret|token|key|credential", options: [.regularExpression, .caseInsensitive]) != nil
          {
            SecureField(label, text: binding)
          } else if ["Body", "Instructions", "Source markdown", "Prompt", "Content", "Text", "Description"].contains(
            label)
          {
            TextEditor(text: binding).font(.body).frame(minHeight: 110).padding(8).paper()
          } else {
            TextField(label, text: binding, axis: .vertical).lineLimit(1...6)
          }
        }
      }
      if !schema["description"].text.isEmpty {
        Text(schema["description"].text).font(.caption).foregroundStyle(Ink.support)
      }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }

  private func optionTitle(_ item: Value, index: Int) -> String {
    let kind = item["properties"]["kind"]["const"].text
    if !kind.isEmpty { return kind.displayName }
    if item["type"] == "null" { return "Reset" }
    if item.fields["const"] != nil { return item["const"].text.displayName }
    if let first = item["required"].list.first { return first.text.displayName }
    return item["type"].text.displayName + " \(index+1)"
  }
}

struct ObjectFields: View {
  let label: String
  let schema: Value
  @Binding var value: Value
  @State private var newKey = ""

  var body: some View {
    let fields = schema["properties"].fields
    let required = schema["required"].list.map(\.text)
    let active = Set(value.fields.keys).subtracting(required)
    let priority = ["title", "name", "description", "body"]
    let keys =
      required + priority.filter { active.contains($0) } + active.subtracting(priority).sorted()
      + Set(fields.keys).subtracting(required).subtracting(active).sorted()
    VStack(alignment: .leading, spacing: 12) {
      if !label.isEmpty { Text(label).font(.headline) }
      ForEach(keys, id: \.self) { key in
        let child = fields[key] ?? schema["additionalProperties"]
        let active = value.fields[key] != nil
        HStack(alignment: .top) {
          if active || required.contains(key) {
            AnyView(Fields(label: key.displayName, schema: child, value: $value[key]))
            if !required.contains(key) {
              Button("Omit", systemImage: "minus.circle") {
                var dict = value.fields
                dict[key] = nil
                value = .object(dict)
              }.labelStyle(.iconOnly).help("Omit \(key.displayName)")
            }
          } else {
            Button(key.displayName, systemImage: "plus.circle") { value[key] = child.initial }
              .buttonStyle(.borderless)
          }
        }
      }
      if schema["additionalProperties"] != .bool(false) {
        HStack {
          TextField("Property name", text: $newKey)
          Button("Add") {
            value[newKey] = schema["additionalProperties"].initial
            newKey = ""
          }
          .disabled(newKey.isEmpty || value.fields[newKey] != nil)
        }
      }
    }.padding(.leading, label.isEmpty ? 0 : 12)
  }
}

/// Free-form protocol fields can carry lists, maps or scalar values.
struct FreeValue: View {
  let label: String
  @Binding var value: Value
  private var kind: String {
    switch value {
    case .object: "object"
    case .array: "array"
    case .string: "string"
    case .number: "number"
    case .bool: "boolean"
    case .null: "null"
    }
  }
  var body: some View {
    VStack(alignment: .leading) {
      Picker(
        label,
        selection: Binding(
          get: { kind },
          set: { next in
            let schema: Value = ["type": .string(next)]
            value = schema.initial
          })
      ) {
        ForEach(["string", "number", "boolean", "object", "array", "null"], id: \.self) { Text($0.displayName) }
      }
      if kind != "null" { AnyView(Fields(label: "", schema: ["type": .string(kind)], value: $value)) }
    }
  }
}
