
plugins {
    id("com.gtnewhorizons.gtnhconvention")
}

// The unit tests under src/test are JUnit 5; the convention plugin leaves the test task on its JUnit 4 default.
tasks.test {
    useJUnitPlatform()
}
