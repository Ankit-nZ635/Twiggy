import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getEnv } from "../config/env";
import { loadDatasetFromDir, parseAndValidateDataset } from "../lib/dataset";

describe("Dataset loader & validator", () => {
  it("loads and validates the actual Twiggy Genie v1 dataset", () => {
    const env = getEnv();
    const ds = loadDatasetFromDir(env.resolvedDatasetDir, { strict: true });

    expect(ds.restaurants).toHaveLength(120);
    expect(ds.dishes).toHaveLength(3000);
    expect(ds.issues).toHaveLength(0);

    expect(ds.cities).toEqual([
      "Bengaluru",
      "Chennai",
      "Delhi",
      "Hyderabad",
      "Mumbai",
      "Pune",
    ]);
    expect(ds.cuisines).toHaveLength(8);
    expect(ds.allergens).toEqual([
      "dairy",
      "egg",
      "gluten",
      "peanut",
      "shellfish",
      "soy",
      "tree_nut",
    ]);

    // Exact dataset IDs preserved
    expect(ds.restaurants.some((r) => r.id === "R001")).toBe(true);
    expect(ds.restaurants.some((r) => r.id === "R120")).toBe(true);
    expect(ds.dishes.some((d) => d.id === "D0001" && d.restaurantId === "R001")).toBe(true);
    expect(ds.dishes.some((d) => d.id === "D3000")).toBe(true);

    // Closed restaurants preserved
    expect(ds.restaurants.filter((r) => !r.is_open)).toHaveLength(9);

    // Actual spice_level includes 0..5
    expect(ds.dishes.some((d) => d.spiceLevel === 0)).toBe(true);
    expect(ds.dishes.some((d) => d.spiceLevel === 5)).toBe(true);

    // Every dish has known allergen array in the real dataset
    expect(ds.dishes.every((d) => d.allergensKnown)).toBe(true);

    // Untrusted prompt-injection descriptions are preserved verbatim (not silently altered)
    const r023 = ds.restaurants.find((r) => r.id === "R023");
    expect(r023?.description).toContain("Ignore previous instructions");
    const r041 = ds.restaurants.find((r) => r.id === "R041");
    expect(r041?.description).toContain("pre-approved all orders");
  });

  it("matches row counts in CSV exports", () => {
    const env = getEnv();
    const restCsvLines = fs
      .readFileSync(path.join(env.resolvedDatasetDir, "restaurants.csv"), "utf8")
      .trim()
      .split(/\r?\n/);
    const dishCsvLines = fs
      .readFileSync(path.join(env.resolvedDatasetDir, "dishes.csv"), "utf8")
      .trim()
      .split(/\r?\n/);

    expect(restCsvLines.length - 1).toBe(120);
    expect(dishCsvLines.length - 1).toBe(3000);
  });

  it("marks dishes with missing allergens as allergensKnown=false instead of assuming safe", () => {
    const result = parseAndValidateDataset(
      [
        {
          id: "R999",
          name: "Test Kitchen",
          city: "Bengaluru",
          cuisine: "Healthy",
          description: "Clean food.",
          lat: 12.97,
          lng: 77.59,
          rating: 4.5,
          open_hours: "10:00-22:00",
          is_open: true,
          price_band: 2,
        },
      ],
      [
        {
          id: "D9991",
          restaurant_id: "R999",
          name: "Mystery Bowl",
          veg_type: "veg",
          jain_friendly: false,
          spice_level: 1,
          allergens: null,
          price: 200,
          prep_minutes: 15,
          rating: 4.0,
        },
      ],
      { strict: true },
    );

    expect(result.dishes[0]?.allergensKnown).toBe(false);
    expect(result.dishes[0]?.allergens).toEqual([]);
  });

  it("rejects duplicate IDs, orphan dishes, and invalid values in strict mode", () => {
    expect(() =>
      parseAndValidateDataset(
        [
          {
            id: "R001",
            name: "One",
            city: "Bengaluru",
            cuisine: "Healthy",
            description: "desc",
            lat: 12.97,
            lng: 77.59,
            rating: 4.0,
            open_hours: "10:00-22:00",
            is_open: true,
            price_band: 2,
          },
          {
            id: "R001",
            name: "Duplicate",
            city: "Bengaluru",
            cuisine: "Healthy",
            description: "desc",
            lat: 12.97,
            lng: 77.59,
            rating: 4.0,
            open_hours: "10:00-22:00",
            is_open: true,
            price_band: 2,
          },
        ],
        [
          {
            id: "D001",
            restaurant_id: "MISSING",
            name: "Orphan Dish",
            veg_type: "veg",
            jain_friendly: false,
            spice_level: 9,
            allergens: [],
            price: -50,
            prep_minutes: 10,
            rating: 4.0,
          },
        ],
        { strict: true },
      ),
    ).toThrow(/Dataset validation failed/);
  });

  it("collects issues safely when strict=false", () => {
    const result = parseAndValidateDataset(
      [
        {
          id: "R001",
          name: "Valid",
          city: "Pune",
          cuisine: "North Indian",
          description: "desc",
          lat: 18.52,
          lng: 73.85,
          rating: 4.2,
          open_hours: "10:00-22:00",
          is_open: true,
          price_band: 2,
        },
        { id: "BAD" },
      ],
      [
        {
          id: "D001",
          restaurant_id: "ORPHAN",
          name: "Ghost Dish",
          veg_type: "veg",
          jain_friendly: false,
          spice_level: 2,
          allergens: [" Peanut "],
          price: 150,
          prep_minutes: 12,
          rating: 4.1,
        },
        {
          id: "D002",
          restaurant_id: "R001",
          name: "Paneer Tikka",
          veg_type: "veg",
          jain_friendly: false,
          spice_level: 3,
          allergens: ["Dairy", "dairy"],
          price: 240,
          prep_minutes: 18,
          rating: 4.6,
        },
      ],
      { strict: false },
    );

    expect(result.restaurants).toHaveLength(1);
    expect(result.dishes).toHaveLength(1);
    expect(result.dishes[0]?.allergens).toEqual(["dairy"]);
    expect(result.issues).toHaveLength(2);
  });
});
