package dev.rei.android.data

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement

/**
 * Decodes a server object with a generated model (`api/ApiModels.kt`, from the published contract), as [ApiJson] does:
 * a field the contract requires must be there, and fields a newer server adds are ignored.
 */
internal inline fun <reified T> JsonObject.decodeApi(): T = ApiJson.decodeFromJsonElement(this)
