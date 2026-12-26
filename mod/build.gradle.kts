import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import java.security.MessageDigest

plugins {
    id("com.gtnewhorizons.gtnhconvention")
}

// The unit tests under src/test are JUnit 5; the convention plugin leaves the test task on its JUnit 4 default.
tasks.test {
    useJUnitPlatform()
}

// Where the route search spends its time, on the simulated terrains under src/test (alu.aiplayer.nav.NavProfile).
// Not part of the build: it measures, so it wants a quiet machine. Writes build/nav-profile.md.
tasks.register<JavaExec>("navProfile") {
    description = "Profiles the route search on simulated terrain."
    group = "verification"
    classpath = sourceSets["test"].runtimeClasspath
    mainClass.set("alu.aiplayer.nav.NavProfile")
    args(layout.buildDirectory.file("nav-profile.md").get().asFile.path)
    jvmArgs("-Xmx2g")
}

// ---- the brain inside the jar ---------------------------------------------------------------------------------
//
// -PbrainDist=<dir> names what `pnpm build:panel && pnpm dist` wrote in brain/ (brain.zip and manifest.json; a
// relative path counts from mod/). The jar then carries the brain as assets/aiplayer/brain.zip, with
// assets/aiplayer/runtime.json saying what the archive, each file in it and the Node build for each platform must
// hash to (alu.aiplayer.brain.BrainRuntime reads it). Without the property the jar has no brain and the mod says so
// when the server starts; -Prelease makes that an error, and also requires the brain to carry the mod's version.
// The Node pins alone (node-runtime.json) are in every jar.

val brainDist: String? = providers.gradleProperty("brainDist").orNull
val releaseBuild: Boolean = providers.gradleProperty("release").isPresent
val modVersion: String = project.version.toString()
val brainResources = layout.buildDirectory.dir("generated/brain-resources")

val embedBrain = tasks.register("embedBrain") {
    description = "Puts the packed brain, its manifest and the Node pins where processResources picks them up."
    val pins = layout.projectDirectory.file("node-runtime.json").asFile
    val dist: File? = brainDist?.let { file(it) }
    val target = brainResources
    val release = releaseBuild
    val version = modVersion
    inputs.file(pins)
    inputs.property("brainDist", brainDist ?: "")
    inputs.property("release", release)
    inputs.property("version", version)
    if (dist != null) inputs.files(File(dist, "brain.zip"), File(dist, "manifest.json")).optional()
    outputs.dir(target)
    doLast {
        val root = target.get().asFile
        root.deleteRecursively()
        val out = File(root, "assets/aiplayer")
        out.mkdirs()
        pins.copyTo(File(out, "node-runtime.json"))
        if (dist == null) {
            if (release) {
                throw GradleException(
                    "-Prelease needs the packed brain: build it with `cd brain && pnpm build:panel && " +
                        "node scripts/dist.ts --version $version`, then pass -PbrainDist=../brain/dist",
                )
            }
            logger.lifecycle("No -PbrainDist: this jar carries NO brain. It builds and tests, but cannot run an AI player.")
            return@doLast
        }
        val zip = File(dist, "brain.zip")
        val manifestFile = File(dist, "manifest.json")
        if (!zip.isFile || !manifestFile.isFile) {
            throw GradleException("-PbrainDist=$dist has no brain.zip and manifest.json; run `pnpm build:panel && pnpm dist` in brain/")
        }
        @Suppress("UNCHECKED_CAST")
        val manifest = JsonSlurper().parse(manifestFile) as Map<String, Any?>
        val digest = MessageDigest.getInstance("SHA-256")
        val sha = digest.digest(zip.readBytes()).joinToString("") { "%02x".format(it) }
        if (sha != manifest["brainSha256"]) {
            throw GradleException("$zip is not the archive $manifestFile describes (sha256 $sha); pack the brain again")
        }
        val files = manifest["files"] as? Map<*, *>
        if (files == null || files.isEmpty()) throw GradleException("$manifestFile lists no files")
        if (release && manifest["version"] != version) {
            throw GradleException(
                "-Prelease: the brain in $dist is version ${manifest["version"]} and the mod is $version; " +
                    "pack it with `node scripts/dist.ts --version $version`",
            )
        }
        val runtime = linkedMapOf(
            "version" to manifest["version"],
            "brainSha256" to sha,
            "files" to files,
            "node" to JsonSlurper().parse(pins),
        )
        File(out, "runtime.json").writeText(JsonOutput.toJson(runtime) + "\n")
        zip.copyTo(File(out, "brain.zip"))
        logger.lifecycle("Embedding the brain ${manifest["version"]} (${zip.length()} bytes, sha256 ${sha.take(12)}…, ${files.size} files)")
    }
}

tasks.processResources {
    from(embedBrain)
}
