package ai.deepseek.harness.mobile

import org.junit.rules.ExternalResource
import org.junit.rules.TestRule
import org.junit.runner.Description
import org.junit.runners.model.Statement
import java.util.Locale

/** Only pin the locale for tests that assert literal Chinese UI strings. */
@Target(AnnotationTarget.FUNCTION)
annotation class ChineseCopy

class ChineseCopyRule : TestRule {
    override fun apply(base: Statement, description: Description): Statement {
        if (description.getAnnotation(ChineseCopy::class.java) == null) return base
        return object : ExternalResource() {
            private lateinit var previous: Locale

            override fun before() {
                previous = Locale.getDefault()
                Locale.setDefault(Locale.SIMPLIFIED_CHINESE)
            }

            override fun after() {
                Locale.setDefault(previous)
            }
        }.apply(base, description)
    }
}
