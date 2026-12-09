@file:Suppress("FunctionName", "ktlint:standard:function-naming")

package expo.modules.kotlin.modules

import expo.modules.kotlin.AppContext

abstract class Module {
  open val appContext: AppContext = AppContext()

  abstract fun definition(): ModuleDefinitionData
}

class ModuleDefinitionData(
  val name: String?,
  val functions: Map<String, SyncFunctionComponent>
)

class SyncFunctionComponent(
  val name: String,
  val body: (Array<out Any?>) -> Any?
)

open class ObjectDefinitionBuilder {
  @PublishedApi
  internal val syncFunctions = mutableMapOf<String, SyncFunctionComponent>()

  @JvmName("FunctionWithoutArgs")
  inline fun Function(
    name: String,
    crossinline body: () -> Any?
  ): SyncFunctionComponent {
    val component = SyncFunctionComponent(name) { body() }
    syncFunctions[name] = component
    return component
  }

  inline fun <reified R> Function(
    name: String,
    crossinline body: () -> R
  ): SyncFunctionComponent {
    val component = SyncFunctionComponent(name) { body() }
    syncFunctions[name] = component
    return component
  }

  inline fun <reified R, reified P0> Function(
    name: String,
    crossinline body: (p0: P0) -> R
  ): SyncFunctionComponent {
    val component = SyncFunctionComponent(name) { args -> body(args[0] as P0) }
    syncFunctions[name] = component
    return component
  }

  inline fun <reified R, reified P0, reified P1> Function(
    name: String,
    crossinline body: (p0: P0, p1: P1) -> R
  ): SyncFunctionComponent {
    val component = SyncFunctionComponent(name) { args ->
      body(args[0] as P0, args[1] as P1)
    }
    syncFunctions[name] = component
    return component
  }

  inline fun <reified R, reified P0, reified P1, reified P2> Function(
    name: String,
    crossinline body: (p0: P0, p1: P1, p2: P2) -> R
  ): SyncFunctionComponent {
    val component = SyncFunctionComponent(name) { args ->
      body(args[0] as P0, args[1] as P1, args[2] as P2)
    }
    syncFunctions[name] = component
    return component
  }
}

class ModuleDefinitionBuilder : ObjectDefinitionBuilder() {
  private var moduleName: String? = null

  fun Name(name: String) {
    moduleName = name
  }

  fun build(): ModuleDefinitionData = ModuleDefinitionData(moduleName, syncFunctions.toMap())
}

inline fun Module.ModuleDefinition(
  crossinline block: ModuleDefinitionBuilder.() -> Unit
): ModuleDefinitionData = ModuleDefinitionBuilder().apply(block).build()
