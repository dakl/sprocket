"""Op registry: each op type registers a JSON Schema and an apply function."""

from collections.abc import Callable
from dataclasses import dataclass
from functools import cached_property
from typing import cast

from build123d import Compound
from jsonschema import exceptions, validators
from jsonschema.protocols import Validator

from sprocket_engine.context import Context
from sprocket_engine.model import JSONObject

type Apply = Callable[[JSONObject, Context], Compound]


@dataclass
class Op:
    """One op type: the schema its features must meet, and how to build one."""

    name: str
    schema: JSONObject
    apply: Apply

    @cached_property
    def _validator(self) -> Validator:
        cls = validators.validator_for(self.schema)
        cls.check_schema(self.schema)
        return cls(self.schema)

    def validate(self, feature: JSONObject) -> None:
        """`jsonschema.validate(feature, self.schema)`, with the validator built once.

        `jsonschema.validate` checks the schema against its meta-schema and
        builds a new validator on every call. Over a 931-feature document that
        was 7 of the 8 seconds a fully cached replay took.
        """
        errors = self._validator.iter_errors(feature)
        error: exceptions.ValidationError | None = exceptions.best_match(errors)  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]  # jsonschema leaves best_match's key argument untyped
        if error is not None:
            raise error


REGISTRY: dict[str, Op] = {}


def register[F](
    name: str, schema: JSONObject
) -> Callable[[Callable[[F, Context], Compound]], Callable[[F, Context], Compound]]:
    """Registers the decorated function as op `name`'s apply.

    The function takes its op's own feature type from `model.py`. The registry
    hands it the feature as JSON, and only after replay has checked that JSON
    against `schema`, which is what makes the cast below true.
    """

    def decorator(
        apply_fn: Callable[[F, Context], Compound],
    ) -> Callable[[F, Context], Compound]:
        def apply_json(feature: JSONObject, ctx: Context) -> Compound:
            return apply_fn(cast("F", cast("object", feature)), ctx)

        REGISTRY[name] = Op(name, schema, apply_json)
        return apply_fn

    return decorator
