package org.acme;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.convert.ConversionService;
import org.springframework.core.convert.support.DefaultConversionService;
import org.springframework.test.context.junit.jupiter.SpringJUnitConfig;

@SpringJUnitConfig(DefaultConversionService.class)
class FrameworkTest {
    @Test
    void injectsConversionService(@Autowired ConversionService conversions) {
        assertEquals(42, conversions.convert("42", Integer.class));
    }
}
